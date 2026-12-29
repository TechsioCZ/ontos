import type { StorefrontSearchLink } from '@app/commerce-search-contracts/domain/storefront-link';
import {
  StorefrontFullSearchResponseSchema,
  StorefrontListingResponseSchema,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { StorefrontAddressesResponseSchema } from '@app/storefront-url-contracts/storefront-addresses';
import type { StorefrontAddressesRequest } from '@app/storefront-url-contracts/storefront-addresses';
import { Duration, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { SearchConsumerCredentialUnavailableError } from '../../src/integrations/storefront-addresses/search-consumer-credential-unavailable-error.ts';
import { SearchConsumerCredential } from '../../src/integrations/storefront-addresses/search-consumer-credential.ts';
import {
  StorefrontAddressesLookupServiceLive,
  StorefrontLinkComposition,
  StorefrontLinkCorrelation,
} from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import type { DiscoveryResponse } from '../../src/query/outcome.ts';
import { withStorefrontLinks } from '../../src/query/storefront-links.ts';

const id = (n: number) => `0198c000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const application = { storefrontAppId: 'reference-shop', storefrontApplicationId: id(2), tenantId };
const productId = id(10);
const variantId = id(11);
const categoryId = id(40);
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const productRef = ref('commerce.catalog.product', productId);
const variantRef = ref('commerce.catalog.variant', variantId);
const categoryRef = ref('commerce.catalog.product-category', categoryId);
const origin = 'https://shop.example.test';

/**
 * What the Registry holds as Current for this application and language at the moment a page is confirmed. A rename or
 * a move changes only this; the hit Search serves stays the same Product or Category. `outage` is a Registry that
 * cannot answer.
 */
interface Registry {
  categories: Map<string, string>;
  outage: boolean;
  products: Map<string, string>;
}

const decode = Schema.decodeUnknownEffect(StorefrontAddressesResponseSchema);
const answerOf = (registry: Registry, { query }: StorefrontAddressesRequest) => {
  if (!Predicate.isTagged(query, 'LINKS')) {
    return { _tag: 'INVALID_REQUEST' };
  }
  const meta = { application, language: query.language, profileRevision: 1, revision: 1 };
  if ('productIds' in query && query.productIds !== undefined) {
    return {
      ...meta,
      _tag: 'LINKS',
      links: query.productIds.flatMap((asked) => {
        const url = registry.products.get(asked);
        return url === undefined ? [] : [{ productId: asked, url }];
      }),
      variantParameter: 'varianta',
    };
  }
  if (!('categoryIds' in query) || query.categoryIds === undefined) {
    return { _tag: 'INVALID_REQUEST' };
  }
  return {
    ...meta,
    _tag: 'CATEGORY_LINKS',
    links: query.categoryIds.flatMap((asked) => {
      const url = registry.categories.get(asked);
      return url === undefined ? [] : [{ categoryId: asked, url }];
    }),
  };
};

/** The installed lookup, reading whatever the Registry holds now; every request it sends is kept. */
const registryOf = Effect.fnUntraced(function* registryOf(registry: Registry) {
  const seen: StorefrontAddressesRequest[] = [];
  const layer = StorefrontAddressesLookupServiceLive.pipe(
    Layer.provide(
      Layer.succeed(SearchConsumerCredential, {
        hasUniqueKey: () => true,
        read: ({ payload }) => {
          seen.push(payload);
          return registry.outage
            ? Effect.fail(new SearchConsumerCredentialUnavailableError({ reason: 'Registry is unavailable' }))
            : decode(answerOf(registry, payload)).pipe(
                Effect.mapError(
                  () => new SearchConsumerCredentialUnavailableError({ reason: 'Invalid Registry response' }),
                ),
              );
        },
      }),
    ),
  );
  return { seen, services: yield* Layer.build(layer) };
});

const page = {
  deadline: Duration.seconds(1),
  languageTag: 'cs-CZ',
  storefrontAppId: application.storefrontAppId,
  storefrontApplicationId: application.storefrontApplicationId,
  tenantId,
};

const confirm = (response: DiscoveryResponse, lookup: Effect.Success<ReturnType<typeof registryOf>>) =>
  withStorefrontLinks(page)(Effect.succeed(response)).pipe(
    Effect.provideContext(lookup.services),
    Effect.updateService(StorefrontLinkComposition, () => Option.some('c'.repeat(64))),
    Effect.updateService(StorefrontLinkCorrelation, () => Option.some(id(99))),
  );

/** One full search page whose Product and Category hits are the same before and after the change. */
const fullSearch = (productTitle: string) =>
  Schema.decodeUnknownSync(StorefrontFullSearchResponseSchema)({
    categories: {
      hits: [{ identity: { categoryRef, kind: 'category' }, title: 'Hrnky' }],
      state: 'ready',
    },
    content: { hits: [], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: {
      hits: [
        {
          identity: { kind: 'product', productRef },
          matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
          title: productTitle,
        },
      ],
      state: 'ready',
    },
    state: 'results',
  });

/** A listing hit on the exact current SKU of one Variant of the Product. */
const exactVariantListing = Schema.decodeUnknownSync(StorefrontListingResponseSchema)({
  appliedSort: 'RELEVANCE',
  metricScope: 'MATCHING_SELECTIONS',
  products: {
    hits: [
      {
        exactTarget: { kind: 'variant', variantRef },
        identity: { kind: 'product', productRef },
        matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: { kind: 'variant', variantRef } }],
        title: 'Modrý hrnek',
      },
    ],
  },
  sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
  state: 'results',
});

const linksOf = (response: DiscoveryResponse) => {
  if (response.state !== 'results') {
    throw new Error('not results');
  }
  return {
    categories:
      'categories' in response && response.categories.state === 'ready'
        ? response.categories.hits.map(({ link }) => link)
        : [],
    products: response.products.hits.map(({ link }) => link),
  };
};

const available = (path: string): StorefrontSearchLink => ({ state: 'available', url: `${origin}${path}` });
const temporarilyUnavailable: StorefrontSearchLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' };
const noRoute: StorefrontSearchLink = { reason: 'NO_ROUTE', state: 'unavailable' };

it.effect('follows a Product rename to its new canonical on the next page and never serves the old address again', () =>
  Effect.gen(function* rename() {
    const registry: Registry = {
      categories: new Map(),
      outage: false,
      products: new Map([[productId, `${origin}/cs/produkt/modry-hrnek`]]),
    };
    const lookup = yield* registryOf(registry);

    expect(linksOf(yield* confirm(fullSearch('Modrý hrnek'), lookup)).products).toStrictEqual([
      available('/cs/produkt/modry-hrnek'),
    ]);
    expect(linksOf(yield* confirm(exactVariantListing, lookup)).products).toStrictEqual([
      available(`/cs/produkt/modry-hrnek?varianta=${variantId}`),
    ]);

    // The Product is renamed: the Registry's Current canonical moves, the old path becomes its redirect.
    registry.products.set(productId, `${origin}/cs/produkt/hrnek-modra-glazura`);
    expect(linksOf(yield* confirm(fullSearch('Hrnek modrá glazura'), lookup)).products).toStrictEqual([
      available('/cs/produkt/hrnek-modra-glazura'),
    ]);
    // The exact Variant keeps its preselection, now on the new canonical.
    expect(linksOf(yield* confirm(exactVariantListing, lookup)).products).toStrictEqual([
      available(`/cs/produkt/hrnek-modra-glazura?varianta=${variantId}`),
    ]);

    // A Registry that cannot answer leaves the link unconfirmed: neither the old nor the last address is served.
    registry.outage = true;
    expect(linksOf(yield* confirm(fullSearch('Hrnek modrá glazura'), lookup)).products).toStrictEqual([
      temporarilyUnavailable,
    ]);
    expect(linksOf(yield* confirm(exactVariantListing, lookup)).products).toStrictEqual([temporarilyUnavailable]);

    // The Registry no longer holds a Current canonical for the Product: there is no route, not a remembered one.
    registry.outage = false;
    registry.products.delete(productId);
    expect(linksOf(yield* confirm(fullSearch('Hrnek modrá glazura'), lookup)).products).toStrictEqual([noRoute]);

    // Every page asked the Registry again, by the Product alone: no title, no slug and no earlier address is sent.
    const productAsks = lookup.seen.filter(({ query }) => 'productIds' in query);
    expect(productAsks).toHaveLength(7);
    for (const ask of productAsks) {
      expect(ask).toStrictEqual({ application, query: { _tag: 'LINKS', language: 'cs-CZ', productIds: [productId] } });
    }
  }),
);

it.effect('serves the Registry address of a Category before and after it moves to another parent', () =>
  Effect.gen(function* reparent() {
    const registry: Registry = {
      categories: new Map([[categoryId, `${origin}/cs/kategorie/hrnky`]]),
      outage: false,
      products: new Map([[productId, `${origin}/cs/produkt/modry-hrnek`]]),
    };
    const lookup = yield* registryOf(registry);
    const categoryLinks = Effect.map(confirm(fullSearch('Modrý hrnek'), lookup), (response) => linksOf(response));

    expect(yield* categoryLinks).toStrictEqual({
      categories: [available('/cs/kategorie/hrnky')],
      products: [available('/cs/produkt/modry-hrnek')],
    });

    // Catalog moves the Category under another parent. The Registry keeps its Current address, so the link stays:
    // Search derives nothing from the ancestor chain.
    expect(yield* categoryLinks).toStrictEqual({
      categories: [available('/cs/kategorie/hrnky')],
      products: [available('/cs/produkt/modry-hrnek')],
    });

    // Without a page, the moved Category disappears instead of retaining its old address.
    registry.categories.delete(categoryId);
    const withdrawn = yield* confirm(fullSearch('Modrý hrnek'), lookup);
    expect(withdrawn).toMatchObject({ categories: { hits: [], state: 'ready' }, state: 'results' });
    expect(linksOf(withdrawn)).toStrictEqual({ categories: [], products: [available('/cs/produkt/modry-hrnek')] });

    // The Registry then gives the moved Category a new canonical: the next page links there, and only the Category
    // changes.
    registry.categories.set(categoryId, `${origin}/cs/kategorie/kuchynske-hrnky`);
    expect(yield* categoryLinks).toStrictEqual({
      categories: [available('/cs/kategorie/kuchynske-hrnky')],
      products: [available('/cs/produkt/modry-hrnek')],
    });

    const categoryAsks = lookup.seen.filter(({ query }) => 'categoryIds' in query);
    expect(categoryAsks).toHaveLength(4);
    for (const ask of categoryAsks) {
      expect(ask).toStrictEqual({
        application,
        query: { _tag: 'LINKS', categoryIds: [categoryId], language: 'cs-CZ' },
      });
    }
  }),
);
