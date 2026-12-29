import type { StorefrontSearchLink } from '@app/commerce-search-contracts/domain/storefront-link';
import {
  StorefrontFullSearchResponseSchema,
  StorefrontListingResponseSchema,
  StorefrontSuggestionsResponseSchema,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { Duration, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontAddressesLookupService } from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import type { ConfirmLinksRequest } from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import { withStorefrontLinks } from '../../src/query/storefront-links.ts';
import type { DiscoveryResponse } from '../../src/query/outcome.ts';

const tenantId = '0198c000-0000-7000-8000-000000000001';
const id = (n: number) => `0198c000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ref = (resourceType: string, n: number, tenant = tenantId) => ({
  moduleId: 'commerce.catalog',
  resourceId: id(n),
  resourceType,
  tenantId: tenant,
});
interface HitExtras {
  readonly exactTarget?: object;
  readonly matchReasons?: readonly object[];
}
const productHit = (n: number, extra: HitExtras = {}) => ({
  identity: { kind: 'product' as const, productRef: ref('commerce.catalog.product', n) },
  matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
  title: `Produkt ${n}`,
  ...extra,
});
const categoryHit = (n: number) => ({
  identity: { categoryRef: ref('commerce.catalog.product-category', n), kind: 'category' as const },
  title: `Kategorie ${n}`,
});
const contentHit = (n: number) => ({
  identity: {
    contentRef: { moduleId: 'commerce.content', resourceId: id(n), resourceType: 'commerce.content.content', tenantId },
    kind: 'content' as const,
    language: 'cs-CZ',
    pageUse: 'about-us',
    publicationRevision: 'r1',
    representationId: 'v1',
  },
  title: `Obsah ${n}`,
});
const tenantContent = (language = 'cs-CZ') => ({
  ...contentHit(50),
  identity: { ...contentHit(50).identity, language, publicationScope: { kind: 'TENANT' } },
});
const contentReference = `content:${id(50)}/about-us/tenant`;
const url = (n: number) => `https://shop.example.test/p-${n}`;
const available = (n: number): StorefrontSearchLink => ({ state: 'available', url: url(n) });
const unavailable: StorefrontSearchLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' };

const page = {
  deadline: Duration.millis(250),
  languageTag: 'cs-CZ',
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: id(2),
  tenantId,
};

const scripted = (answer: (request: ConfirmLinksRequest) => ReadonlyMap<string, StorefrontSearchLink>) => {
  const asked: ConfirmLinksRequest[] = [];
  const lookup = StorefrontAddressesLookupService.of({
    confirm: (request) => {
      asked.push(request);
      return Effect.succeed(answer(request));
    },
  });
  return { asked, lookup };
};

const run = (response: DiscoveryResponse, service?: ReturnType<typeof scripted>) =>
  withStorefrontLinks(page)(Effect.succeed(response)).pipe(
    service === undefined
      ? (effect) => effect
      : Effect.provideService(StorefrontAddressesLookupService, service.lookup),
  );

const fullOf = Schema.decodeUnknownSync(StorefrontFullSearchResponseSchema);
const listingOf = Schema.decodeUnknownSync(StorefrontListingResponseSchema);
const suggestionsOf = Schema.decodeUnknownSync(StorefrontSuggestionsResponseSchema);

const results = (): DiscoveryResponse =>
  fullOf({
    categories: { hits: [categoryHit(40)], state: 'ready' },
    content: { hits: [tenantContent(), contentHit(50), tenantContent('en')], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: { hits: [productHit(10), productHit(11)], state: 'ready' },
    state: 'results',
  });

it.effect('confirms eligible hits together without sharing a Content link across languages or unverified scopes', () =>
  Effect.gen(function* attach() {
    const service = scripted(
      () =>
        new Map<string, StorefrontSearchLink>([
          [`product:${id(10)}`, available(10)],
          [`product:${id(11)}`, { reason: 'NO_ROUTE', state: 'unavailable' }],
          [`category:${id(40)}`, available(40)],
          [contentReference, available(50)],
        ]),
    );
    const response = yield* run(results(), service);
    expect(service.asked).toHaveLength(1);
    expect(service.asked[0]).toMatchObject({ language: 'cs-CZ', storefrontAppId: 'reference-shop', tenantId });
    expect(service.asked[0]?.targets.map(({ reference }) => reference)).toStrictEqual([
      `product:${id(10)}`,
      `product:${id(11)}`,
      `category:${id(40)}`,
      contentReference,
    ]);
    if (
      response.state !== 'results' ||
      !('categories' in response) ||
      response.categories.state !== 'ready' ||
      response.content.state !== 'ready'
    ) {
      throw new Error('not a full search');
    }
    expect(response.products.hits.map(({ link }) => link)).toStrictEqual([
      available(10),
      { reason: 'NO_ROUTE', state: 'unavailable' },
    ]);
    expect(response.categories.hits[0]?.link).toStrictEqual(available(40));
    expect(response.content.hits.map(({ link }) => link)).toStrictEqual([available(50), unavailable, unavailable]);
  }),
);

it.effect('is unavailable for a hit the service did not answer, and for every hit when no service is installed', () =>
  Effect.gen(function* missing() {
    const silent = scripted(() => new Map());
    const none = yield* run(results(), silent);
    const without = yield* run(results());
    for (const response of [none, without]) {
      if (response.state !== 'results' || !('products' in response)) {
        throw new Error('not results');
      }
      expect(response.products.hits.map(({ link }) => link)).toStrictEqual([unavailable, unavailable]);
    }
  }),
);

const variantHit = (n: number, variant: number) => {
  const exactTarget = { kind: 'variant' as const, variantRef: ref('commerce.catalog.variant', variant) };
  return productHit(n, {
    exactTarget,
    matchReasons: [
      {
        codeKind: 'sku',
        kind: 'current_code',
        target: { kind: 'variant', variantRef: exactTarget.variantRef },
      },
    ],
  });
};
const listingWith = (...hits: readonly object[]) =>
  listingOf({
    appliedSort: 'RELEVANCE',
    metricScope: 'MATCHING_SELECTIONS',
    products: { hits },
    sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
    state: 'results',
  });
const productLinksOf = (response: DiscoveryResponse) => {
  if (response.state !== 'results' || !('products' in response)) {
    throw new Error('not results');
  }
  return response.products.hits.map(({ link }) => link);
};

it.effect('keeps the exact Variant answer or refusal even when the Product has a link', () =>
  Effect.gen(function* exactVariant() {
    const reference = `variant:${id(10)}:${id(99)}`;
    for (const answer of [
      available(99),
      unavailable,
      { reason: 'NO_ROUTE', state: 'unavailable' } as const,
      undefined,
    ]) {
      const answers = new Map<string, StorefrontSearchLink>([[`product:${id(10)}`, available(10)]]);
      if (answer !== undefined) {
        answers.set(reference, answer);
      }
      const service = scripted(() => answers);
      const response = yield* run(listingWith(variantHit(10, 99)), service);
      expect(service.asked[0]?.targets.map((ask) => ask.reference)).toStrictEqual([reference]);
      expect(productLinksOf(response)).toStrictEqual([answer ?? unavailable]);
    }
  }),
);

it.effect('keeps an exact Package Option while linking to the Product without preselection', () =>
  Effect.gen(function* exactPackage() {
    const exactTarget = {
      kind: 'package_option',
      packageDefinitionRef: ref('commerce.catalog.package-definition', 88),
      variantRef: ref('commerce.catalog.variant', 99),
    };
    const hit = productHit(10, {
      exactTarget,
      matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: exactTarget }],
    });
    const reference = `product:${id(10)}`;
    const link = { navigationHint: 'not_applied', state: 'available', url: url(10) } as const;
    const service = scripted(() => new Map([[reference, link]]));
    const response = yield* run(listingWith(hit), service);
    expect(service.asked).toMatchObject([{ targets: [{ hint: id(88), reference }] }]);
    expect(productLinksOf(response)).toStrictEqual([link]);
    expect(response).toMatchObject({ products: { hits: [{ exactTarget }] } });
  }),
);

it.effect('asks no exact Variant for a Product whose match names no Variant', () =>
  Effect.gen(function* plain() {
    const service = scripted(() => new Map());
    yield* run(listingWith(productHit(10), productHit(11)), service);
    expect(service.asked[0]?.targets.map(({ reference }) => reference)).toStrictEqual([
      `product:${id(10)}`,
      `product:${id(11)}`,
    ]);
  }),
);

it.effect('sends the Market the page was verified for, and the correlation id, with the ask', () =>
  Effect.gen(function* market() {
    const service = scripted(() => new Map());
    const verified = {
      ...page,
      market: { marketId: 'online', sellingLegalEntityId: id(666) },
    };
    yield* withStorefrontLinks(verified)(Effect.succeed(results())).pipe(
      Effect.provideService(StorefrontAddressesLookupService, service.lookup),
    );
    expect(service.asked[0]).toMatchObject({
      market: { marketId: 'online', sellingLegalEntityId: id(666) },
    });
    const bare = scripted(() => new Map());
    yield* run(results(), bare);
    expect(bare.asked[0]?.market).toBeUndefined();
  }),
);

it.effect('links the suggestion groups and leaves a disabled group, an empty query and a restart as they are', () =>
  Effect.gen(function* suggestions() {
    const service = scripted(
      () =>
        new Map([
          [`product:${id(10)}`, available(10)],
          [contentReference, available(50)],
        ]),
    );
    const response = yield* run(
      suggestionsOf({
        groups: [
          { group: 'PRODUCTS', hits: [productHit(10)] },
          { group: 'CATEGORIES', hits: [] },
          { group: 'CONTENT', hits: [tenantContent(), contentHit(50), tenantContent('en')] },
        ],
        state: 'suggestions',
      }),
      service,
    );
    if (response.state !== 'suggestions') {
      throw new Error('not suggestions');
    }
    const [products, , content] = response.groups;
    expect(products?.hits[0]).toMatchObject({ link: available(10) });
    expect(service.asked[0]?.targets.map(({ reference }) => reference)).toStrictEqual([
      `product:${id(10)}`,
      contentReference,
    ]);
    expect(content?.hits.map(({ link }) => link)).toStrictEqual([available(50), unavailable, unavailable]);
    for (const same of [{ state: 'empty_query' }, { state: 'restart_required' }, { state: 'disabled' }] as const) {
      const quiet = scripted(() => new Map());
      expect(yield* run(same, quiet)).toStrictEqual(same);
      expect(quiet.asked).toHaveLength(0);
    }
  }),
);

it.effect('asks nothing of the application for a Product of another Tenant', () =>
  Effect.gen(function* foreign() {
    const service = scripted(() => new Map());
    const response = yield* run(
      listingOf({
        appliedSort: 'RELEVANCE',
        metricScope: 'MATCHING_SELECTIONS',
        products: {
          hits: [
            {
              ...productHit(10),
              identity: { kind: 'product', productRef: ref('commerce.catalog.product', 10, id(777)) },
            },
          ],
        },
        sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
        state: 'results',
      }),
      service,
    );
    expect(service.asked).toHaveLength(0);
    if (response.state !== 'results' || !('products' in response)) {
      throw new Error('not results');
    }
    expect(response.products.hits[0]?.link).toStrictEqual(unavailable);
  }),
);

it.effect('omits unroutable Categories and Content but keeps Products and unconfirmed links', () =>
  Effect.gen(function* routes() {
    const missing = { reason: 'NO_ROUTE', state: 'unavailable' } as const;
    const service = scripted(({ targets }) => new Map(targets.map(({ reference }) => [reference, missing])));
    const full = yield* run(results(), service);
    expect(full).toMatchObject({
      categories: { hits: [], state: 'ready' },
      content: { hits: [{ link: unavailable }, { link: unavailable }], state: 'ready' },
      products: { hits: [{ link: missing }, { link: missing }] },
    });
    const suggestions = yield* run(
      suggestionsOf({
        groups: [
          { group: 'PRODUCTS', hits: [productHit(10)] },
          { group: 'CATEGORIES', hits: [categoryHit(40)] },
          { group: 'CONTENT', hits: [tenantContent()] },
        ],
        state: 'suggestions',
      }),
      service,
    );
    expect(suggestions).toMatchObject({
      groups: [
        { group: 'PRODUCTS', hits: [{ link: missing }] },
        { group: 'CATEGORIES', hits: [] },
        { group: 'CONTENT', hits: [] },
      ],
    });
  }),
);

it.effect('keeps a Category and Content hit whose owner could not confirm a route', () =>
  Effect.gen(function* outage() {
    const service = scripted(
      () =>
        new Map<string, StorefrontSearchLink>([
          [`category:${id(40)}`, unavailable],
          [contentReference, unavailable],
        ]),
    );
    const full = yield* run(results(), service);
    expect(full).toMatchObject({
      categories: { hits: [{ link: unavailable }], state: 'ready' },
      content: { hits: [{ link: unavailable }, { link: unavailable }, { link: unavailable }], state: 'ready' },
    });
    const suggestions = yield* run(
      suggestionsOf({
        groups: [
          { group: 'CATEGORIES', hits: [categoryHit(40)] },
          { group: 'CONTENT', hits: [tenantContent()] },
        ],
        state: 'suggestions',
      }),
      service,
    );
    expect(suggestions).toMatchObject({
      groups: [
        { group: 'CATEGORIES', hits: [{ link: unavailable }] },
        { group: 'CONTENT', hits: [{ link: unavailable }] },
      ],
    });
  }),
);
