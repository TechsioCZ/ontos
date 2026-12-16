import { StorefrontProductSearchResponseSchema } from '@app/commerce-search-contracts/storefront-product-search';
import { makeCatalogSearchPricingWire } from '@app/catalog-selection-contracts/testing/catalog-search-pricing';
import { CatalogSearchPricingResponseSchema } from '@app/catalog-selection-contracts/catalog-search-pricing';
import type { CatalogSearchPricingResponse } from '@app/catalog-selection-contracts/catalog-search-pricing';
import type { CustomerPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { CurrentPricingAlternativesRequestSchema } from '@app/pricing-contracts/current-pricing-alternatives';
import { Array as Arr, DateTime, Effect, Layer, Queue, Redacted, Ref, Result, Schema, Struct } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { readRetailPricingAlternatives } from '../../api/ingress/retail-pricing-alternatives.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const profileId = '22222222-2222-4222-8222-222222222222';
const marketId = '33333333-3333-4333-8333-333333333333';
const sellingLegalEntityId = '44444444-4444-4444-8444-444444444444';
const operationTime = '2026-12-01T08:00:00.000Z';
const now = DateTime.toEpochMillis(DateTime.makeUnsafe(operationTime));
const validUntil = '2026-12-01T08:01:00.000Z';
const scope = {
  channelId: 'B2C',
  currencyCode: 'CZK',
  marketId,
  operationTime,
  outcome: 'ISSUED',
  sellingLegalEntityId,
  validUntil,
} as const;
const actor = { kind: 'PRINCIPAL', principalId: '55555555-5555-4555-8555-555555555555' } as const;
const purchasingContext = {
  accessDecision: { decisionRef: 'access', decisionRevision: '1' },
  actor,
  commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
  contextRef: 'context',
  contextRevision: '1',
  currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
  subject: {
    authorizationSubject: { kind: 'RETAIL' },
    kind: 'PROFILE',
    profileRef: {
      moduleId: 'commerce.customer-context',
      resourceId: profileId,
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId,
    },
  },
} as const;
const {
  bare,
  expectedBasis,
  group,
  id,
  pack,
  productRef,
  response: responseWire,
  unitRef,
} = makeCatalogSearchPricingWire({
  amount: '1',
  assessedAt: DateTime.makeUnsafe('2026-12-01T07:59:59.000Z'),
  tenantId,
  validUntil: DateTime.makeUnsafe(validUntil),
});

const decodeResponse = Schema.decodeUnknownSync(CatalogSearchPricingResponseSchema);
const verified = (response: CatalogSearchPricingResponse) => {
  if (response.kind !== 'verified') {
    throw new Error('Expected verified Catalog fixture');
  }
  return response;
};
const bareExpiry = '2026-12-01T08:05:00.000Z';
const catalogResponse = verified(
  decodeResponse({
    ...responseWire,
    handoffs: [
      {
        ...bare.handoff,
        completeness: { ...bare.handoff.completeness, nextApplicabilityBoundary: bareExpiry },
        evidence: { ...bare.handoff.evidence, validUntil: bareExpiry },
      },
      pack.handoff,
    ],
  }),
);
const bounded = (nextBoundary: string) =>
  verified(decodeResponse({ ...catalogResponse, basis: { ...expectedBasis, nextBoundary } }));
const retail = { marketId, retailProfileId: profileId };
const languageTag = 'cs-CZ';
const pageWire = {
  appliedSort: 'RELEVANCE',
  products: {
    hits: [
      {
        identity: { kind: 'product', productRef },
        matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
        title: 'Drill',
      },
    ],
    total: { kind: 'exact', value: 1 },
  },
  retailPricing: {
    catalog: {
      kind: 'verified',
      pricing: catalogResponse,
      selections: { basis: expectedBasis, kind: 'verified', products: [group] },
    },
    context: {
      ...retail,
      channel: 'B2C',
      evaluatedAt: '2026-12-01T07:59:59.000Z',
      evidenceRef: `v1:${'a'.repeat(64)}`,
      languageTag,
      nextApplicabilityBoundary: validUntil,
      principalId: actor.principalId,
      sellingLegalEntityId,
      storefrontAppId: 'shop',
      storefrontApplicationId: id(13),
      subject: { bindingId: id(14), kind: 'RETAIL', profileId },
      tenantId,
      visibility: 'PUBLIC',
    },
    publication: 'b'.repeat(64),
    validUntil,
  },
  state: 'results',
};
const decodePage = Schema.decodeUnknownSync(StorefrontProductSearchResponseSchema);
const page = decodePage(pageWire);
if (page.state !== 'results' || page.retailPricing === undefined) {
  throw new Error('Expected priced listing');
}
const listing = { ...page, retailPricing: page.retailPricing };
const withPricing = (pricing: typeof catalogResponse) => {
  const { catalog } = listing.retailPricing;
  const basis = pricing.basis.nextBoundary === undefined ? catalog.selections.basis : pricing.basis;
  const end = Arr.reduce(
    pricing.handoffs,
    DateTime.makeUnsafe(basis.nextBoundary ?? validUntil),
    (limit, { evidence }) =>
      evidence.validUntil === undefined ? limit : DateTime.min(limit, DateTime.makeUnsafe(evidence.validUntil)),
  );
  return {
    ...listing,
    retailPricing: {
      ...listing.retailPricing,
      catalog: { ...catalog, pricing, selections: { ...catalog.selections, basis } },
      validUntil: end,
    },
  };
};
const alternatives = catalogResponse.handoffs.map((handoff, index) => ({
  handoff,
  occurrenceId: `selection-${index}`,
}));
const prices = alternatives.map(({ occurrenceId }, index) => ({
  amount: index === 0 ? '12.50' : '25.75',
  currencyCode: 'CZK',
  monetaryBoundary: 'PRE_TAX',
  nextApplicabilityBoundary: validUntil,
  observedAt: operationTime,
  occurrenceId,
}));
const issued = { ...scope, purchasingContext };
const delegateFor = (grants: Ref.Ref<readonly string[]>, kind: string) => (audience: string) => {
  const grant = `${kind}:${audience}`;
  return Ref.update(grants, (prior) => [...prior, grant]).pipe(
    Effect.as({
      apiBaseUrl: new URL(`https://owner.example.test/${audience}-api`),
      authorization: Redacted.make(grant),
      compositionRevision: 'revision-1',
    }),
  );
};
const run = (
  view: CustomerPurchasingContextView,
  finishBy = DateTime.toEpochMillis(DateTime.makeUnsafe(validUntil)),
  response: typeof catalogResponse = catalogResponse,
  responsePrices: readonly (Omit<(typeof prices)[number], 'nextApplicabilityBoundary'> & {
    nextApplicabilityBoundary?: string;
  })[] = prices,
  marketExpiry: string = validUntil,
  advanceAt?: string,
  pageInput: typeof StorefrontProductSearchResponseSchema.Type = withPricing(response),
  marketTime = operationTime,
) =>
  Effect.gen(function* runRead() {
    const rollback = advanceAt === 'rollback';
    yield* TestClock.setTime(now);
    const grants = yield* Ref.make<readonly string[]>([]);
    const channel: StorefrontCustomerChannelContext = {
      channel: 'B2C',
      correlationId: 'listing',
      customer: {
        delegate: (audience) =>
          delegateFor(
            grants,
            'customer',
          )(audience).pipe(
            Effect.tap(() => {
              if (rollback && audience === 'pricing') {
                return TestClock.setTime(now - 1);
              }
              return audience === advanceAt ? TestClock.setTime(now + 1000) : Effect.void;
            }),
          ),
      },
      delegate: (audience) =>
        delegateFor(
          grants,
          'workload',
        )(audience).pipe(Effect.tap(() => (advanceAt === 'workload' ? TestClock.setTime(now + 1000) : Effect.void))),
      refuse: (cause) => makeStorefrontProblem(cause, 'listing').pipe(Effect.flatMap(Effect.fail)),
      sellingLegalEntityId,
      startedAtMillis: now,
      storefrontAppId: 'shop',
      tenantId,
    };
    const requests = yield* Queue.unbounded<Request>();
    const routes = new Map([
      [
        '/commerce-customer-context-api/reads/storefront-purchasing-context',
        Response.json({ ...scope, marketContextRef: 'market', operationTime: marketTime, validUntil: marketExpiry }),
      ],
      ['/commerce-customer-context-api/reads/customer-purchasing-context', Response.json(view)],
      ['/pricing-api/reads/current-pricing-alternatives', Response.json({ kind: 'verified', prices: responsePrices })],
    ]);
    const returning = yield* Queue.unbounded<() => void>();
    const delayedPath = new Map([
      ['return', '/pricing-api/reads/current-pricing-alternatives'],
      ['market-return', '/commerce-customer-context-api/reads/storefront-purchasing-context'],
      ['customer-return', '/commerce-customer-context-api/reads/customer-purchasing-context'],
    ]).get(advanceAt ?? '');
    if (delayedPath !== undefined) {
      yield* Queue.take(returning).pipe(
        Effect.flatMap((resume) => TestClock.setTime(now + 1000).pipe(Effect.andThen(Effect.sync(resume)))),
        Effect.forkScoped,
      );
    }
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      Queue.offerUnsafe(requests, request);
      const path = new URL(request.url).pathname;
      if (path === delayedPath) {
        const resumed = Promise.withResolvers<null>();
        Queue.offerUnsafe(returning, () => resumed.resolve(null));
        await resumed.promise;
      }
      return routes.get(path)?.clone() ?? new Response(null, { status: 404 });
    };
    const result = yield* readRetailPricingAlternatives(channel, pageInput, retail, languageTag, finishBy).pipe(
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
      Effect.result,
    );
    const sent = yield* Queue.clear(requests);
    const pricing = sent.find(
      (request) => new URL(request.url).pathname === '/pricing-api/reads/current-pricing-alternatives',
    );
    return {
      body: pricing === undefined ? '' : yield* Effect.promise(() => pricing.text()),
      calls: sent.map((request) => request.headers.get('authorization')),
      grants: yield* Ref.get(grants),
      result,
    };
  });

it.effect('uses one customer context and one customer Pricing grant for the entire exact roster', () =>
  Effect.gen(function* verifyRoster() {
    const { body, calls, grants, result } = yield* run({ ...scope, purchasingContext });
    expect(result._tag).toBe('Success');
    if (Result.isSuccess(result)) {
      expect(result.success.answer).toStrictEqual({ kind: 'verified', prices });
      expect(result.success.retailPricing).toStrictEqual(listing.retailPricing);
      expect(DateTime.formatIso(result.success.validUntil)).toBe(validUntil);
    }
    expect(grants).toStrictEqual([
      'workload:commerce-customer-context',
      'customer:commerce-customer-context',
      'customer:pricing',
    ]);
    expect(calls).toStrictEqual(grants);
    const { purchases } = Schema.decodeUnknownSync(Schema.fromJsonString(CurrentPricingAlternativesRequestSchema))(
      body,
    );
    expect(purchases.map(({ decision }) => decision.lines)).toStrictEqual(
      alternatives.map(({ handoff, occurrenceId }) => [
        { catalog: handoff, occurrenceId, pricingBasis: { quantity: '1', unitRef } },
      ]),
    );
    for (const { decision, subject } of purchases) {
      expect(decision.operationTime).toBe(operationTime);
      expect(decision.purchasingContext).toStrictEqual(purchasingContext);
      expect(subject).toStrictEqual(purchasingContext.subject);
    }
  }),
);

it.effect('prices the Catalog roster even when Search ranks the product without selections first', () =>
  Effect.gen(function* reverseRank() {
    const emptyRef = { ...productRef, resourceId: id(20) };
    const products = [group, { productRef: emptyRef, productRevision: 1, selections: [] }];
    const { retailPricing } = pageWire;
    const { catalog } = retailPricing;
    const input = decodePage({
      ...pageWire,
      products: {
        hits: [
          { ...pageWire.products.hits[0], identity: { kind: 'product', productRef: emptyRef }, title: 'Saw' },
          ...pageWire.products.hits,
        ],
        total: { kind: 'exact', value: 2 },
      },
      retailPricing: {
        ...retailPricing,
        catalog: {
          ...catalog,
          pricing: { ...catalog.pricing, products },
          selections: { ...catalog.selections, products },
        },
      },
    });
    const { result } = yield* run(issued, undefined, catalogResponse, prices, validUntil, undefined, input);
    expect(result._tag).toBe('Success');
    if (Result.isSuccess(result)) {
      expect(result.success.listing).toStrictEqual(input);
      expect(result.success.answer.prices).toStrictEqual(prices);
    }
  }),
);

it.effect('refuses a backward clock step during Pricing delegation before sending credentials', () =>
  Effect.gen(function* rollback() {
    const { calls, grants, result } = yield* run(issued, undefined, catalogResponse, prices, validUntil, 'rollback');
    expect(grants.at(-1)).toBe('customer:pricing');
    expect(calls).not.toContain('customer:pricing');
    expect(result._tag).toBe('Failure');
  }),
);

it.effect('bounds customer issuance by Market, not the shorter listing budget', () =>
  Effect.gen(function* marketWindow() {
    for (const view of [
      { ...issued, operationTime: '2026-12-01T07:59:59.999Z' },
      { ...issued, operationTime: '2026-12-01T08:00:00.001Z' },
      { ...issued, validUntil: '2026-12-01T08:01:00.001Z' },
    ]) {
      const { grants, result } = yield* run(view);
      expect(result._tag).toBe('Failure');
      expect(grants).toStrictEqual(['workload:commerce-customer-context', 'customer:commerce-customer-context']);
    }
    const { result } = yield* run(issued, now + 1000);
    expect(result._tag).toBe('Success');
    if (Result.isSuccess(result)) {
      expect(DateTime.toEpochMillis(result.success.validUntil)).toBe(now + 1000);
    }
  }),
);

it.effect('takes no grants after deadline and no Pricing grant for guest, expired or mismatched context', () =>
  Effect.gen(function* refuseContext() {
    expect((yield* run({ ...scope, purchasingContext }, now)).grants).toStrictEqual([]);
    for (const view of [
      { ...scope, purchasingContext, validUntil: operationTime },
      { ...scope, marketId: profileId, purchasingContext },
      { ...scope, currencyCode: 'EUR', purchasingContext },
      {
        ...scope,
        purchasingContext: {
          ...purchasingContext,
          actor: { guestEvidenceRef: 'evidence', guestSessionRef: 'session', kind: 'GUEST' },
        },
      },
    ] as const) {
      const { grants, result } = yield* run(view);
      expect(result._tag).toBe('Failure');
      expect(grants).toStrictEqual(['workload:commerce-customer-context', 'customer:commerce-customer-context']);
    }
  }),
);

it.effect('rejects omitted or substituted occurrences and expired price windows', () =>
  Effect.gen(function* rejectPrices() {
    for (const response of [
      prices.slice(1),
      prices.map((price) => ({ ...price, occurrenceId: 'selection-0' })),
      prices.map((price) => Struct.omit(price, ['nextApplicabilityBoundary'])),
      prices.map((price) => ({ ...price, nextApplicabilityBoundary: '2026-12-01T08:01:00.001Z' })),
      prices.map((price) => (price.occurrenceId === 'selection-0' ? { ...price, occurrenceId: 'other' } : price)),
      prices.map((price) => ({ ...price, nextApplicabilityBoundary: operationTime })),
    ]) {
      const { grants, result } = yield* run(issued, undefined, catalogResponse, response);
      expect(grants.at(-1)).toBe('customer:pricing');
      expect(result._tag).toBe('Failure');
    }
  }),
);
it.effect('withholds Pricing credentials for expired Market or unbound earlier Catalog evidence', () =>
  Effect.gen(function* rejectWindows() {
    const expired = yield* run(issued, undefined, catalogResponse, prices, operationTime);
    expect(expired.result._tag).toBe('Failure');
    expect(expired.grants).toStrictEqual(['workload:commerce-customer-context']);
    for (const [expiry, boundary] of [
      [operationTime, operationTime],
      ['2026-12-01T08:02:00.000Z', validUntil],
      [undefined, validUntil],
      [validUntil, undefined],
    ] as const) {
      const handoffs = catalogResponse.handoffs.map((handoff) => {
        const { completeness, evidence } = handoff;
        return {
          ...handoff,
          completeness:
            boundary === undefined
              ? Struct.omit(completeness, ['nextApplicabilityBoundary'])
              : { ...completeness, nextApplicabilityBoundary: boundary },
          evidence: expiry === undefined ? Struct.omit(evidence, ['validUntil']) : { ...evidence, validUntil: expiry },
        };
      });
      const { grants, result } = yield* run(issued, undefined, { ...catalogResponse, handoffs });
      expect(result._tag).toBe('Failure');
      expect(grants).not.toContain('customer:pricing');
    }
  }),
);

it.effect('makes no owner calls for a missing option and handoff, or stale basis', () =>
  Effect.gen(function* rejectCatalog() {
    for (const response of [
      verified(
        decodeResponse(
          makeCatalogSearchPricingWire({
            amount: '2',
            assessedAt: DateTime.makeUnsafe(operationTime),
            tenantId,
            validUntil: DateTime.makeUnsafe(validUntil),
          }).response,
        ),
      ),
      verified(
        decodeResponse({
          ...catalogResponse,
          handoffs: [bare.handoff],
          products: [{ ...group, productRef, selections: [bare.choice] }],
        }),
      ),
      verified(decodeResponse({ ...catalogResponse, basis: { ...expectedBasis, sourceEpoch: '1' } })),
    ] as const) {
      const { calls, grants, result } = yield* run(issued, undefined, response);
      expect(result._tag).toBe('Failure');
      expect(grants).toStrictEqual([]);
      expect(calls).toStrictEqual([]);
    }
  }),
);

it.effect('uses the customer currency even when the provisional storefront currency differs', () =>
  Effect.gen(function* customerCurrency() {
    const currencyCode = 'EUR';
    const view = {
      ...issued,
      currencyCode,
      purchasingContext: {
        ...purchasingContext,
        currencyResolution: { ...purchasingContext.currencyResolution, currencyCode },
      },
    };
    const { body, result } = yield* run(
      view,
      undefined,
      catalogResponse,
      prices.map((price) => ({ ...price, currencyCode })),
    );
    expect(result._tag).toBe('Success');
    const { purchases } = Schema.decodeUnknownSync(Schema.fromJsonString(CurrentPricingAlternativesRequestSchema))(
      body,
    );
    expect(purchases.every(({ decision }) => decision.currencyCode === currencyCode)).toBe(true);
    expect((yield* run(view)).result._tag).toBe('Failure');
  }),
);

it.effect('stops before owner HTTP when delegation reaches the listing cutoff', () =>
  Effect.gen(function* delegationCutoff() {
    const current = bounded('2026-12-01T08:00:01.000000Z');
    for (const [stage, count] of [
      ['workload', 0],
      ['commerce-customer-context', 1],
    ] as const) {
      const answer = yield* run(issued, undefined, current, prices, validUntil, stage);
      expect(answer.result._tag).toBe('Failure');
      expect(answer.grants).toHaveLength(count + 1);
      expect(answer.calls).toHaveLength(count);
    }
  }),
);

it.effect('requires both context issuances between their own post-grant dispatch and return', () =>
  Effect.gen(function* issuanceWindow() {
    const later = '2026-12-01T08:00:01.000Z';
    const fresh = { ...issued, operationTime: later };
    const currentPrices = prices.map((price) => ({ ...price, observedAt: later }));
    for (const [stage, count] of [
      ['workload', 1],
      ['commerce-customer-context', 2],
    ] as const) {
      const stale = yield* run(issued, undefined, catalogResponse, prices, validUntil, stage);
      expect(stale.result._tag).toBe('Failure');
      expect(stale.calls).toHaveLength(count);
      expect(stale.grants).toHaveLength(count);
    }
    const future = yield* run(fresh, undefined, catalogResponse, currentPrices, validUntil, undefined, listing, later);
    expect(future.result._tag).toBe('Failure');
    expect(future.calls).toHaveLength(1);
    for (const stage of ['market-return', 'customer-return']) {
      const answer = yield* run(
        fresh,
        undefined,
        catalogResponse,
        currentPrices,
        validUntil,
        stage,
        listing,
        stage === 'market-return' ? later : operationTime,
      );
      expect(answer.result._tag).toBe('Success');
      expect(answer.calls).toHaveLength(3);
    }
  }),
);

it.effect('fences the earlier Catalog basis before grants, at operation and before dispatch', () =>
  Effect.gen(function* basisWindow() {
    const stale = yield* run(issued, undefined, bounded('2026-12-01T08:00:00.000000Z'));
    expect(stale.grants).toStrictEqual([]);
    expect(stale.result._tag).toBe('Failure');
    const current = bounded('2026-12-01T08:00:01.000000Z');
    expect((yield* run(issued, undefined, current)).result._tag).toBe('Success');
    const late = yield* run(issued, undefined, current, prices, validUntil, 'return');
    expect(late.calls).toContain('customer:pricing');
    expect(late.result._tag).toBe('Failure');
    for (const audience of ['commerce-customer-context', 'pricing']) {
      const { calls, grants, result } = yield* run(issued, undefined, current, prices, validUntil, audience);
      expect(result._tag).toBe('Failure');
      expect(calls).not.toContain('customer:pricing');
      if (audience !== 'pricing') {
        expect(calls).toStrictEqual(['workload:commerce-customer-context']);
        expect(grants).not.toContain('customer:pricing');
      }
    }
  }),
);

it.effect('checks each price against its own handoff, independently of response order', () =>
  Effect.gen(function* individualWindows() {
    const early = '2026-12-01T08:00:30.000Z';
    const response = verified(
      decodeResponse({
        ...catalogResponse,
        handoffs: catalogResponse.handoffs.map((handoff, index) =>
          index === 1
            ? {
                ...handoff,
                completeness: { ...handoff.completeness, nextApplicabilityBoundary: early },
                evidence: { ...handoff.evidence, validUntil: early },
              }
            : handoff,
        ),
      }),
    );
    expect((yield* run(issued, undefined, response)).result._tag).toBe('Failure');
    const matching = prices
      .map((price, index) => (index === 1 ? { ...price, nextApplicabilityBoundary: early } : price))
      .toReversed();
    expect((yield* run(issued, undefined, response, matching)).result._tag).toBe('Success');
  }),
);

it.effect('does not release prices that outlive the issued customer context', () =>
  Effect.gen(function* customerBoundary() {
    const view = { ...issued, validUntil: '2026-12-01T08:00:30.000Z' };
    expect((yield* run(view)).result._tag).toBe('Failure');
    const earlier = prices.map((price) => ({ ...price, nextApplicabilityBoundary: '2026-12-01T08:00:25.000Z' }));
    expect((yield* run(view, undefined, catalogResponse, earlier)).result._tag).toBe('Success');
  }),
);

it.effect('rejects partial pages and cross-scope discovery before any delegation', () =>
  Effect.gen(function* rejectListing() {
    const { products, retailPricing } = listing;
    const { context } = retailPricing;
    for (const input of [
      Struct.omit(listing, ['retailPricing']),
      { ...listing, products: { ...products, total: { kind: 'exact' as const, value: 2 } } },
      { ...listing, products: { ...products, hits: [] } },
      ...[
        { marketId: profileId },
        { retailProfileId: id(16), subject: { ...context.subject, profileId: id(16) } },
        { sellingLegalEntityId: id(17) },
        { tenantId: id(18) },
        { storefrontAppId: 'elsewhere' },
        { languageTag: 'en-US' },
        { evaluatedAt: DateTime.makeUnsafe(now + 1) },
      ].map((change) => ({ ...listing, retailPricing: { ...retailPricing, context: { ...context, ...change } } })),
    ]) {
      const { grants, result } = yield* run(issued, undefined, catalogResponse, prices, validUntil, undefined, input);
      expect(result._tag).toBe('Failure');
      expect(grants).toStrictEqual([]);
    }
  }),
);
it.effect('requires the same principal and tenant and a post-delegation observation', () =>
  Effect.gen(function* checkDispatch() {
    for (const change of [
      { actor: { ...actor, principalId: id(15) } },
      {
        subject: {
          ...purchasingContext.subject,
          profileRef: { ...purchasingContext.subject.profileRef, tenantId: id(16) },
        },
      },
    ]) {
      const answer = yield* run({ ...issued, purchasingContext: { ...purchasingContext, ...change } });
      expect(answer.result._tag).toBe('Failure');
      expect(answer.grants).not.toContain('customer:pricing');
    }
    const stale = yield* run(issued, undefined, catalogResponse, prices, validUntil, 'pricing');
    expect(stale.calls).toContain('customer:pricing');
    expect(stale.result._tag).toBe('Failure');
  }),
);
