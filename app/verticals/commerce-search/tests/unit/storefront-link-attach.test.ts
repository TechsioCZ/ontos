import type { StorefrontSearchLink } from '@app/commerce-search-contracts/domain/storefront-link';
import {
  StorefrontFullSearchResponseSchema,
  StorefrontListingResponseSchema,
  StorefrontSuggestionsResponseSchema,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { Duration, Effect, Layer, Schema } from 'effect';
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
  readonly matchReasons?: readonly object[];
  readonly targetHint?: object;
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
    pageUse: 'page.main',
    publicationRevision: 'r1',
    representationId: 'v1',
  },
  title: `Obsah ${n}`,
});
const url = (n: number) => `https://shop.example.test/p-${n}`;
const available = (n: number, navigationHint?: 'applied' | 'not_applied'): StorefrontSearchLink =>
  navigationHint === undefined
    ? { state: 'available', url: url(n) }
    : { navigationHint, state: 'available', url: url(n) };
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
  const layer = Layer.succeed(StorefrontAddressesLookupService, {
    confirm: (request) => {
      asked.push(request);
      return Effect.succeed(answer(request));
    },
  });
  return { asked, layer };
};

const run = (response: DiscoveryResponse, service?: ReturnType<typeof scripted>) =>
  withStorefrontLinks(page)(Effect.succeed(response)).pipe(
    service === undefined ? (effect) => effect : Effect.provide(service.layer),
  );

const fullOf = Schema.decodeUnknownSync(StorefrontFullSearchResponseSchema);
const listingOf = Schema.decodeUnknownSync(StorefrontListingResponseSchema);
const suggestionsOf = Schema.decodeUnknownSync(StorefrontSuggestionsResponseSchema);

const results = (): DiscoveryResponse =>
  fullOf({
    categories: { hits: [categoryHit(40)], state: 'ready' },
    content: { hits: [contentHit(50)], state: 'ready' },
    products: { hits: [productHit(10), productHit(11)], state: 'ready' },
    state: 'results',
  });

it.effect('puts the confirmed link on every Product and Category hit in one call, and never asks for Content', () =>
  Effect.gen(function* attach() {
    const service = scripted(
      () =>
        new Map<string, StorefrontSearchLink>([
          [`product:${id(10)}`, available(10)],
          [`product:${id(11)}`, { reason: 'NO_ROUTE', state: 'unavailable' }],
          [`category:${id(40)}`, available(40)],
        ]),
    );
    const response = yield* run(results(), service);
    expect(service.asked).toHaveLength(1);
    expect(service.asked[0]).toMatchObject({ language: 'cs-CZ', storefrontAppId: 'reference-shop', tenantId });
    expect(service.asked[0]?.targets.map(({ reference }) => reference)).toStrictEqual([
      `product:${id(10)}`,
      `product:${id(11)}`,
      `category:${id(40)}`,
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
    // Content has no scoped read yet: a Tenant text never stands in, so its address is not asked and is not a "no route"
    expect(response.content.hits[0]?.link).toStrictEqual(unavailable);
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
  const targetHint = { kind: 'variant' as const, variantRef: ref('commerce.catalog.variant', variant) };
  return productHit(n, {
    matchReasons: [
      {
        codeKind: 'sku',
        kind: 'current_code',
        target: { kind: 'variant', variantRef: targetHint.variantRef },
      },
    ],
    targetHint,
  });
};
const listingWith = (...hits: readonly object[]) =>
  listingOf({ appliedSort: 'RELEVANCE', products: { hits }, state: 'results' });
const productLinksOf = (response: DiscoveryResponse) => {
  if (response.state !== 'results' || !('products' in response)) {
    throw new Error('not results');
  }
  return response.products.hits.map(({ link }) => link);
};

it.effect(
  'asks a hinted Product as a hint and as its exact Variant, and prefers the exact link that kept the Variant',
  () =>
    Effect.gen(function* hinted() {
      const exactUrl = `${url(10)}?varianta=${id(99)}`;
      const service = scripted(
        () =>
          new Map<string, StorefrontSearchLink>([
            [`product:${id(10)}`, available(10, 'not_applied')],
            [`variant:${id(10)}:${id(99)}`, { state: 'available', url: exactUrl }],
          ]),
      );
      const response = yield* run(listingWith(variantHit(10, 99)), service);
      expect(service.asked[0]?.targets).toMatchObject([
        { hint: `variant:${id(99)}`, reference: `product:${id(10)}` },
        { reference: `variant:${id(10)}:${id(99)}` },
      ]);
      expect(service.asked[0]?.targets[1]).not.toHaveProperty('hint');
      // the exact link carries no hint: it is not one, and the Product's hint outcome is not blurred into it
      expect(productLinksOf(response)).toStrictEqual([{ state: 'available', url: exactUrl }]);
      // the hit's own hint is untouched by the confirmation
      expect(
        response.state === 'results' && 'products' in response && response.products.hits[0]?.targetHint,
      ).toMatchObject({ kind: 'variant' });
    }),
);

it.effect('falls back to the hinted Product link when the application did not keep the exact Variant', () =>
  Effect.gen(function* fallback() {
    for (const exactAnswer of [unavailable, { reason: 'NO_ROUTE', state: 'unavailable' } as const, undefined]) {
      const answers = new Map<string, StorefrontSearchLink>([[`product:${id(10)}`, available(10, 'not_applied')]]);
      if (exactAnswer !== undefined) {
        answers.set(`variant:${id(10)}:${id(99)}`, exactAnswer);
      }
      const response = yield* run(
        listingWith(variantHit(10, 99)),
        scripted(() => answers),
      );
      expect(productLinksOf(response)).toStrictEqual([available(10, 'not_applied')]);
    }
    // and nothing is ever made of an exact answer when the Product itself is not answered
    const response = yield* run(
      listingWith(variantHit(10, 99)),
      scripted(() => new Map([[`variant:${id(10)}:${id(99)}`, available(10)]])),
    );
    expect(productLinksOf(response)[0]).toStrictEqual(available(10));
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
    yield* withStorefrontLinks(verified)(Effect.succeed(results())).pipe(Effect.provide(service.layer));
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
    const service = scripted(() => new Map([[`product:${id(10)}`, available(10)]]));
    const response = yield* run(
      suggestionsOf({
        groups: [
          { group: 'PRODUCTS', hits: [productHit(10)] },
          { group: 'CATEGORIES', hits: [] },
          { group: 'CONTENT', hits: [contentHit(50)] },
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
    expect(content?.hits[0]).toMatchObject({ link: unavailable });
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
        products: {
          hits: [
            {
              ...productHit(10),
              identity: { kind: 'product', productRef: ref('commerce.catalog.product', 10, id(777)) },
            },
          ],
        },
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
