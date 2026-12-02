import { describe, expect, it } from 'effect-rstest';
import { Effect, Result, Schema } from 'effect';

import { CommerceSearchContextClaimsSchema, decodeCommerceSearchContextClaims } from '../../shared/domain/context.ts';
import {
  CommerceSearchCategoryIdentitySchema,
  CommerceSearchContentIdentitySchema,
  CommerceSearchProductIdentitySchema,
} from '../../shared/domain/identity.ts';
import { CommerceSearchSourceRevisionSchema } from '../../shared/domain/owner-evidence.ts';
import {
  CommerceSearchOutcomeSchema,
  CommerceSearchRequestSchema,
  CommerceSearchResultsSchema,
  decodeCommerceSearchOutcome,
  decodeCommerceSearchRequest,
} from '../../shared/search-contracts.ts';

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
const ready = { hits: [], state: 'ready' };
const safeZero = { categories: ready, content: ready, products: ready, state: 'results' };

describe('customer request boundary', () => {
  it('accepts query text without granting context or selecting an index', () => {
    expect(
      Schema.decodeUnknownSync(CommerceSearchRequestSchema, { onExcessProperty: 'error' })({ query: 'vrták' }),
    ).toEqual({ query: 'vrták' });
  });

  it.each(['tenantId', 'moduleId', 'index', 'customer', 'principal', 'permissions', 'language'])(
    'rejects a caller-supplied %s rather than silently ignoring it',
    (key) => {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(CommerceSearchRequestSchema, { onExcessProperty: 'error' })({
            [key]: 'x',
            query: 'vrták',
          }),
        ),
      ).toBe(true);
    },
  );

  it.effect('retains the native Schema failure instead of discarding it into a business outcome', () =>
    Effect.gen(function* invalidRequest() {
      const result = yield* Effect.result(decodeCommerceSearchRequest({ query: 42, tenantId }));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(Schema.isSchemaError(result.failure)).toBe(true);
      }
    }),
  );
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
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CommerceSearchResultsSchema, { onExcessProperty: 'error' })({
          ...safeZero,
          products: { hits: [productHit, { ...productHit, title: 'Another matching variant' }], state: 'ready' },
        }),
      ),
    ).toBe(true);
    expect(
      Schema.decodeUnknownSync(CommerceSearchResultsSchema, { onExcessProperty: 'error' })({
        ...safeZero,
        products: { hits: [productHit], state: 'ready' },
      }).products.hits,
    ).toHaveLength(1);
  });

  it('does not turn a hit into a purchase, price, URL or selection grant', () => {
    for (const field of ['purchaseEligible', 'price', 'url', 'catalogSelection', 'permission']) {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(CommerceSearchResultsSchema, { onExcessProperty: 'error' })({
            ...safeZero,
            products: { hits: [{ ...productHit, [field]: true }], state: 'ready' },
          }),
        ),
      ).toBe(true);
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
  it.effect('rejects hidden metadata through the exported native strict decoder', () =>
    Effect.gen(function* strictOutcome() {
      const result = yield* Effect.result(
        decodeCommerceSearchOutcome({ ...safeZero, products: { ...ready, omittedCount: 7 } }),
      );
      expect(Result.isFailure(result)).toBe(true);
    }),
  );

  it('keeps safe zero, empty query, disabled and unavailable distinct', () => {
    expect(Schema.decodeUnknownSync(CommerceSearchOutcomeSchema, { onExcessProperty: 'error' })(safeZero)).toEqual(
      safeZero,
    );
    expect(
      Schema.decodeUnknownSync(CommerceSearchOutcomeSchema, { onExcessProperty: 'error' })({ state: 'empty_query' }),
    ).toEqual({
      state: 'empty_query',
    });
    const disabled = { ...safeZero, categories: { state: 'disabled' }, content: { state: 'disabled' } };
    expect(Schema.decodeUnknownSync(CommerceSearchOutcomeSchema, { onExcessProperty: 'error' })(disabled)).toEqual(
      disabled,
    );
    const unavailable = { code: 'commerce_search_unavailable', retryable: true, state: 'unavailable' };
    expect(Schema.decodeUnknownSync(CommerceSearchOutcomeSchema, { onExcessProperty: 'error' })(unavailable)).toEqual(
      unavailable,
    );
  });

  it('keeps invalid input separate from valid safe zero', () => {
    const invalid = { code: 'commerce_search_invalid', reason: 'invalid_query', state: 'invalid' };
    expect(Schema.decodeUnknownSync(CommerceSearchOutcomeSchema, { onExcessProperty: 'error' })(invalid)).toEqual(
      invalid,
    );
  });

  it('does not disable mandatory Full Search Products or disguise an owner outage as group degradation', () => {
    for (const invalid of [
      { ...safeZero, products: { state: 'disabled' } },
      { ...safeZero, content: { state: 'unavailable' } },
      { ...safeZero, categories: { hits: [], state: 'disabled' } },
    ]) {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(CommerceSearchOutcomeSchema, { onExcessProperty: 'error' })(invalid),
        ),
      ).toBe(true);
    }
  });

  it.each(['partial', 'omittedCount', 'degraded', 'indexTotal', 'complete', 'hiddenProducts'])(
    'rejects disclosure of internal %s metadata',
    (field) => {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(CommerceSearchOutcomeSchema, { onExcessProperty: 'error' })({
            ...safeZero,
            [field]: true,
          }),
        ),
      ).toBe(true);
    },
  );

  it('does not expose internal dependency details in public unavailability', () => {
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CommerceSearchOutcomeSchema, { onExcessProperty: 'error' })({
          code: 'commerce_search_unavailable',
          owner: 'hidden-owner',
          retryable: true,
          state: 'unavailable',
        }),
      ),
    ).toBe(true);
  });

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
