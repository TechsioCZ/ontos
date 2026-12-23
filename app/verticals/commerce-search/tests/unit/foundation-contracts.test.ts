import { describe, expect, it } from 'effect-rstest';

import { getReadCalls } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { Effect, Option, Result, Schema } from 'effect';

import { CommerceSearchContextClaimsSchema, decodeCommerceSearchContextClaims } from '../../shared/domain/context.ts';
import {
  CommerceSearchCategoryIdentitySchema,
  CommerceSearchContentIdentitySchema,
  CommerceSearchProductIdentitySchema,
} from '@app/commerce-search-contracts/domain/identity';
import { CommerceSearchSourceRevisionSchema } from '../../shared/domain/owner-evidence.ts';
import { storefrontProductSearchOperation } from '@app/commerce-search-contracts/storefront-product-search';
import { storefrontSearchSuggestionsOperation } from '@app/commerce-search-contracts/storefront-search-suggestions';
import { storefrontSearchOperation } from '@app/commerce-search-contracts/storefront-search';
import { guestPreviewRead } from '../../src/api/guest-preview.read.ts';
import { storefrontProductSearchRead } from '../../src/api/storefront-product-search.read.ts';
import { storefrontSearchSuggestionsRead } from '../../src/api/storefront-search-suggestions.read.ts';
import { storefrontSearchRead } from '../../src/api/storefront-search.read.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const anotherTenant = '22222222-2222-4222-8222-222222222222';
const resourceId = '33333333-3333-4333-8333-333333333333';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const productHit = {
  identity: { kind: 'product', productRef },
  title: 'Public title',
};
const categoryRef = { ...productRef, resourceType: 'commerce.catalog.product-category' };
const context = {
  customer: { kind: 'guest' },
  language: 'cs',
  legalEntityRef: {
    moduleId: 'core.identity',
    resourceId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  purpose: 'storefront_discovery',
  storefront: {
    allowedChannels: ['B2C'],
    allowedOrigins: [],
    effectiveAt: '2026-12-01T10:00:00.000Z',
    effectiveInterval: { effectiveFrom: '2026-11-01T00:00:00.000Z' },
    lifecycle: 'ACTIVE',
    observedAt: '2026-12-01T10:00:00.000Z',
    outcome: 'CURRENT',
    ownerRevision: '1',
    requestedChannel: 'B2C',
    storefrontAppId: 'storefront-a',
    tenantId,
  },
  tenantId,
};
const strict = { onExcessProperty: 'error' } as const;
const ready = { hits: [], state: 'ready' };
const safeZero = {
  categories: ready,
  content: ready,
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: ready,
  state: 'results',
};
const publicHit = { ...productHit, matchReasons: [] };
const languageTag = 'cs';
const listing = storefrontProductSearchOperation;
const fullSearch = storefrontSearchOperation;
const suggestions = storefrontSearchSuggestionsOperation;
const requests = {
  fullSearch: Schema.decodeUnknownOption(fullSearch.request, strict),
  listing: Schema.decodeUnknownOption(listing.request, strict),
  suggestions: Schema.decodeUnknownOption(suggestions.request, strict),
};
const responses = {
  fullSearch: Schema.decodeUnknownOption(fullSearch.response, strict),
  listing: Schema.decodeUnknownOption(listing.response, strict),
  suggestions: Schema.decodeUnknownOption(suggestions.response, strict),
};
const unavailableBody = { code: 'commerce_search_unavailable', retryable: true, state: 'unavailable' };
const invalidBody = { code: 'commerce_search_invalid', reason: 'invalid_query', state: 'invalid' };
const listingPage = {
  appliedSort: 'RELEVANCE',
  facets: {
    groups: [
      {
        key: { kind: 'category' },
        kind: 'values',
        values: [{ count: 1, value: { categoryRef, kind: 'category' } }],
      },
    ],
    state: 'ready',
  },
  metricScope: 'MATCHING_SELECTIONS',
  products: { hits: [publicHit], next: 'opaque-cursor', total: { kind: 'exact', value: 1 } },
  sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
  state: 'results',
};
const fullPage = { ...safeZero, products: { ...ready, hits: [publicHit], total: { kind: 'exact', value: 1 } } };

describe('published storefront requests', () => {
  it("accepts each operation's own valid request", () => {
    for (const request of [
      { languageTag, query: 'vrták' },
      { filters: { categories: [categoryRef] }, languageTag },
      { cursor: 'opaque-cursor', facets: 'include', languageTag, pageSize: 24, query: 'vrták', sort: 'TITLE_ASC' },
    ]) {
      expect(Option.isSome(requests.listing(request))).toBe(true);
    }
    expect(
      Option.isSome(requests.fullSearch({ cursor: 'opaque-cursor', languageTag, pageSize: 12, query: 'vrták' })),
    ).toBe(true);
    expect(Option.isSome(requests.suggestions({ languageTag, query: 'v' }))).toBe(true);
    expect(Option.isSome(requests.suggestions({ languageTag, query: 'v'.repeat(200) }))).toBe(true);
    expect(Option.isSome(requests.suggestions({ languageTag, query: '' }))).toBe(false);
    expect(Option.isSome(requests.suggestions({ languageTag, query: 'v'.repeat(201) }))).toBe(false);
  });

  it('rejects a listing with neither query nor filter', () => {
    expect(Option.isSome(requests.listing({ languageTag }))).toBe(false);
    expect(Option.isSome(requests.listing({ filters: {}, languageTag }))).toBe(false);
  });

  it.each(['tenantId', 'moduleId', 'index', 'customer', 'principal', 'permissions', 'marketId'])(
    'rejects a caller-supplied %s on every operation rather than silently ignoring it',
    (key) => {
      const request = { [key]: 'x', languageTag, query: 'vrták' };
      expect(Option.isNone(requests.fullSearch(request))).toBe(true);
      expect(Option.isNone(requests.listing(request))).toBe(true);
      expect(Option.isNone(requests.suggestions(request))).toBe(true);
    },
  );

  it("rejects the other operations' private fields", () => {
    const query = { languageTag, query: 'vrták' };
    for (const request of [
      { ...query, filters: { categories: [categoryRef] } },
      { ...query, sort: 'RELEVANCE' },
    ]) {
      expect(Option.isNone(requests.fullSearch(request))).toBe(true);
      expect(Option.isNone(requests.suggestions(request))).toBe(true);
    }
    expect(Option.isSome(requests.suggestions({ ...query, cursor: 'opaque-cursor' }))).toBe(false);
    expect(Option.isSome(requests.suggestions({ ...query, pageSize: 5 }))).toBe(false);
  });
});

describe('owner-qualified result identities', () => {
  it('retains the Catalog Product identity rather than a variant or index ID', () => {
    expect(
      Schema.decodeUnknownSync(CommerceSearchProductIdentitySchema, { onExcessProperty: 'error' })(productHit.identity),
    ).toEqual(productHit.identity);
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CommerceSearchProductIdentitySchema, { onExcessProperty: 'error' })({
          kind: 'product',
          productRef: { ...productRef, resourceType: 'commerce.catalog.variant' },
        }),
      ),
    ).toBe(true);
  });

  it('keeps Category identity distinct from Product identity', () => {
    expect(
      Schema.decodeUnknownSync(CommerceSearchCategoryIdentitySchema, { onExcessProperty: 'error' })({
        categoryRef,
        kind: 'category',
      }).categoryRef,
    ).toEqual(categoryRef);
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CommerceSearchCategoryIdentitySchema, { onExcessProperty: 'error' })({
          categoryRef: productRef,
          kind: 'category',
        }),
      ),
    ).toBe(true);
  });

  it('requires an exact Content representation, publication revision, language and use', () => {
    // Syntactic fixture only; no Content owner adapter or permission is being simulated.
    const identity = {
      contentRef: { ...productRef, moduleId: 'fixture.editorial', resourceType: 'fixture.editorial.page' },
      kind: 'content',
      language: 'cs',
      pageUse: 'page',
      publicationRevision: '7',
      representationId: 'representation-cs-7',
    };
    expect(
      Schema.decodeUnknownSync(CommerceSearchContentIdentitySchema, { onExcessProperty: 'error' })(identity),
    ).toEqual(identity);
    for (const key of ['contentRef', 'language', 'pageUse', 'publicationRevision', 'representationId']) {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(CommerceSearchContentIdentitySchema, { onExcessProperty: 'error' })(
            Object.fromEntries(Object.entries(identity).filter(([field]) => field !== key)),
          ),
        ),
      ).toBe(true);
    }
  });

  it('rejects duplicate Product hits instead of counting Variant matches as Products', () => {
    const duplicate = [publicHit, { ...publicHit, title: 'Another matching variant' }];
    expect(Option.isSome(responses.fullSearch({ ...fullPage, products: { ...ready, hits: duplicate } }))).toBe(false);
    expect(Option.isSome(responses.listing({ ...listingPage, products: { hits: duplicate } }))).toBe(false);
    expect(Option.isSome(responses.fullSearch(fullPage))).toBe(true);
  });

  it('does not turn a hit into a purchase, price, URL or selection grant', () => {
    for (const field of ['purchaseEligible', 'price', 'url', 'catalogSelection', 'permission']) {
      const hits = [{ ...publicHit, [field]: true }];
      expect(Option.isSome(responses.fullSearch({ ...fullPage, products: { ...ready, hits } }))).toBe(false);
      expect(Option.isSome(responses.listing({ ...listingPage, products: { hits } }))).toBe(false);
    }
  });
});

describe('scope claims are data, never authentication', () => {
  it.effect('uses the native strict decoder, including nested unknown fields', () =>
    Effect.gen(function* strictContextClaims() {
      const result = yield* Effect.result(
        decodeCommerceSearchContextClaims({
          ...context,
          customer: { ...context.customer, authenticated: true },
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
    }),
  );

  it('supports Guest discovery without a Guest session', () => {
    expect(
      Schema.decodeUnknownSync(CommerceSearchContextClaimsSchema, { onExcessProperty: 'error' })(context).customer,
    ).toEqual({ kind: 'guest' });
  });

  it('rejects a cross-Tenant application or Legal Entity', () => {
    for (const foreign of [
      { ...context, storefront: { ...context.storefront, tenantId: anotherTenant } },
      { ...context, legalEntityRef: { ...context.legalEntityRef, tenantId: anotherTenant } },
    ]) {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(CommerceSearchContextClaimsSchema, { onExcessProperty: 'error' })(foreign),
        ),
      ).toBe(true);
    }
  });

  it('reuses Storefront Registry Current interval/channel constraints', () => {
    for (const storefront of [
      { ...context.storefront, effectiveInterval: { effectiveFrom: '2027-01-01T00:00:00.000Z' } },
      { ...context.storefront, lifecycle: 'SUSPENDED' },
      { ...context.storefront, requestedChannel: 'B2B' },
    ]) {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(CommerceSearchContextClaimsSchema, { onExcessProperty: 'error' })({
            ...context,
            storefront,
          }),
        ),
      ).toBe(true);
    }
  });

  it('has no staff purpose or client-supplied authorization flag', () => {
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CommerceSearchContextClaimsSchema, { onExcessProperty: 'error' })({
          ...context,
          purpose: 'staff_search',
        }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CommerceSearchContextClaimsSchema, { onExcessProperty: 'error' })({
          ...context,
          authenticated: true,
        }),
      ),
    ).toBe(true);
  });

  it('requires Retail Principal, profile and binding references in the same Tenant', () => {
    const customer = {
      kind: 'retail',
      principal: { principalId: resourceId, tenantId },
      profileBindingRef: {
        moduleId: 'commerce.customer-context',
        resourceId,
        resourceType: 'commerce.customer-context.retail-portal-profile-binding',
        tenantId,
      },
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
    };
    expect(
      Schema.decodeUnknownSync(CommerceSearchContextClaimsSchema, { onExcessProperty: 'error' })({
        ...context,
        customer,
      }).customer.kind,
    ).toBe('retail');
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CommerceSearchContextClaimsSchema, { onExcessProperty: 'error' })({
          ...context,
          customer: { ...customer, profileRef: { ...customer.profileRef, tenantId: anotherTenant } },
        }),
      ),
    ).toBe(true);
  });

  it('can describe B2B claims but does not mint a Permission or an authenticated object', () => {
    const b2b = {
      ...context,
      customer: {
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId,
          resourceType: 'party.registry.counterparty',
          tenantId,
        },
        kind: 'b2b',
        principal: { principalId: resourceId, tenantId },
      },
      storefront: { ...context.storefront, allowedChannels: ['B2B'], requestedChannel: 'B2B' },
    };
    const claims = Schema.decodeUnknownSync(CommerceSearchContextClaimsSchema, { onExcessProperty: 'error' })(b2b);
    expect(claims.customer.kind).toBe('b2b');
    expect(claims).not.toHaveProperty('permission');
    expect(claims).not.toHaveProperty('authenticated');
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CommerceSearchContextClaimsSchema, { onExcessProperty: 'error' })({
          ...b2b,
          customer: { ...b2b.customer, principal: { principalId: resourceId, tenantId: anotherTenant } },
        }),
      ),
    ).toBe(true);
  });
});

describe('truthful public outcomes', () => {
  it('answers empty_query on all three operations', () => {
    const empty = { state: 'empty_query' };
    expect(Option.isSome(responses.fullSearch(empty))).toBe(true);
    expect(Option.isSome(responses.listing(empty))).toBe(true);
    expect(Option.isSome(responses.suggestions(empty))).toBe(true);
  });

  it('answers restart_required only where a cursor exists', () => {
    expect(Option.isSome(responses.listing({ state: 'restart_required' }))).toBe(true);
    expect(Option.isSome(responses.fullSearch({ state: 'restart_required' }))).toBe(true);
    expect(Option.isSome(responses.suggestions({ state: 'restart_required' }))).toBe(false);
  });

  it('answers disabled only for suggestions', () => {
    expect(Option.isSome(responses.suggestions({ state: 'disabled' }))).toBe(true);
    expect(Option.isSome(responses.listing({ state: 'disabled' }))).toBe(false);
    expect(Option.isSome(responses.fullSearch({ state: 'disabled' }))).toBe(false);
  });

  it('decodes a page of the right shape', () => {
    expect(Option.isSome(responses.listing(listingPage))).toBe(true);
    expect(Option.isSome(responses.listing({ ...listingPage, facets: { state: 'unavailable' } }))).toBe(true);
    expect(Option.isSome(responses.fullSearch(fullPage))).toBe(true);
    const disabled = { ...safeZero, categories: { state: 'disabled' }, content: { state: 'disabled' } };
    expect(Option.isSome(responses.fullSearch(disabled))).toBe(true);
    expect(
      Option.isSome(
        responses.suggestions({
          groups: [{ group: 'PRODUCTS', hits: [publicHit] }],
          state: 'suggestions',
        }),
      ),
    ).toBe(true);
  });

  it('never publishes unavailable or invalid as a success body', () => {
    for (const body of [unavailableBody, invalidBody]) {
      expect(Option.isNone(responses.fullSearch(body))).toBe(true);
      expect(Option.isNone(responses.listing(body))).toBe(true);
      expect(Option.isNone(responses.suggestions(body))).toBe(true);
    }
  });

  it('does not disable mandatory Full Search Products or disguise an owner outage as group degradation', () => {
    for (const invalid of [
      { ...safeZero, products: { state: 'disabled' } },
      { ...safeZero, content: { state: 'unavailable' } },
      { ...safeZero, categories: { state: 'unavailable' } },
      { ...safeZero, categories: { hits: [], state: 'disabled' } },
    ]) {
      expect(Option.isSome(responses.fullSearch(invalid))).toBe(false);
    }
  });

  it.each(['partial', 'omittedCount', 'degraded', 'indexTotal', 'complete', 'hiddenProducts'])(
    'rejects disclosure of internal %s metadata',
    (field) => {
      const listingBody = {
        appliedSort: 'RELEVANCE',
        metricScope: 'MATCHING_SELECTIONS',
        products: { hits: [publicHit] },
        sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
        state: 'results',
      };
      const suggestionsBody = { groups: [{ group: 'PRODUCTS', hits: [publicHit] }], state: 'suggestions' };
      expect(Option.isSome(responses.listing(listingBody))).toBe(true);
      expect(Option.isSome(responses.suggestions(suggestionsBody))).toBe(true);
      const hit = { ...publicHit, [field]: true };
      expect(Option.isSome(responses.fullSearch({ ...safeZero, [field]: true }))).toBe(false);
      expect(Option.isSome(responses.fullSearch({ ...safeZero, products: { ...ready, [field]: 7 } }))).toBe(false);
      expect(Option.isSome(responses.fullSearch({ ...safeZero, products: { ...ready, hits: [hit] } }))).toBe(false);
      expect(Option.isSome(responses.listing({ ...listingBody, [field]: true }))).toBe(false);
      expect(
        Option.isSome(responses.listing({ ...listingBody, products: { ...listingBody.products, [field]: 7 } })),
      ).toBe(false);
      expect(
        Option.isSome(responses.listing({ ...listingBody, products: { ...listingBody.products, hits: [hit] } })),
      ).toBe(false);
      expect(Option.isSome(responses.suggestions({ ...suggestionsBody, [field]: true }))).toBe(false);
      expect(
        Option.isSome(
          responses.suggestions({ ...suggestionsBody, groups: [{ ...suggestionsBody.groups[0], [field]: 7 }] }),
        ),
      ).toBe(false);
      expect(
        Option.isSome(
          responses.suggestions({
            ...suggestionsBody,
            groups: [{ ...suggestionsBody.groups[0], hits: [hit] }],
          }),
        ),
      ).toBe(false);
      expect(Option.isSome(responses.listing({ ...listingPage, [field]: true }))).toBe(false);
      expect(
        Option.isSome(responses.listing({ ...listingPage, products: { ...listingPage.products, [field]: 7 } })),
      ).toBe(false);
      expect(
        Option.isSome(
          responses.suggestions({
            groups: [{ group: 'PRODUCTS', hits: [{ ...publicHit, [field]: 7 }] }],
            state: 'suggestions',
          }),
        ),
      ).toBe(false);
    },
  );

  it('retains exact source revision provenance without making it disclosure authority', () => {
    expect(
      Schema.decodeUnknownSync(CommerceSearchSourceRevisionSchema, { onExcessProperty: 'error' })({
        revision: '12',
        sourceRef: productRef,
      }),
    ).toEqual({ revision: '12', sourceRef: productRef });
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CommerceSearchSourceRevisionSchema, { onExcessProperty: 'error' })({
          authorized: true,
          revision: '12',
          sourceRef: productRef,
        }),
      ),
    ).toBe(true);
  });
});

describe('storefront read calls', () => {
  it('declares Retail pricing only for listings, signed-in calls for every storefront read, no group call', () => {
    for (const [read, entrypointKey] of [
      [guestPreviewRead, 'commerce.search.api.guest-preview'],
      [storefrontProductSearchRead, 'commerce.search.api.storefront-product-search'],
      [storefrontSearchRead, 'commerce.search.api.storefront-search'],
      [storefrontSearchSuggestionsRead, 'commerce.search.api.storefront-search-suggestions'],
    ] as const) {
      const calls = getReadCalls(read);
      expect(read.descriptor.entrypoint.entrypointKey).toBe(entrypointKey);
      const expected = {
        'commerce.search.api.guest-preview': [
          'companyCoverage',
          'coverage',
          'decideNow',
          'disclosure',
          'guest',
          'signedIn',
        ],
        'commerce.search.api.storefront-product-search': [
          'catalogPricing',
          'companyCoverage',
          'coverage',
          'decideNow',
          'disclosure',
          'guest',
          'signedIn',
          'stockRoster',
        ],
        'commerce.search.api.storefront-search': [
          'companyCoverage',
          'coverage',
          'decideNow',
          'disclosure',
          'guest',
          'signedIn',
          'stockRoster',
        ],
        'commerce.search.api.storefront-search-suggestions': [
          'companyCoverage',
          'coverage',
          'decideNow',
          'disclosure',
          'guest',
          'signedIn',
        ],
      } as const;
      expect(Object.keys(calls)).toEqual(expected[entrypointKey]);
      expect(calls).toEqual(discoveryQueryCalls(entrypointKey));
    }
  });
});
