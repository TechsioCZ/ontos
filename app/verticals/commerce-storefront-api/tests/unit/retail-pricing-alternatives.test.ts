import { pricingLeaseEnd } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import {
  StorefrontPurchasingContextViewSchema,
  CustomerPurchasingContextViewSchema,
} from '@app/commerce-customer-context-contracts/purchasing-context';
import { StorefrontProductSearchResponseSchema } from '@app/commerce-search-contracts/storefront-product-search';
import { makeCatalogSearchPricingWire } from '@app/catalog-selection-contracts/testing/catalog-search-pricing';
import { CatalogSearchPricingResponseSchema } from '@app/catalog-selection-contracts/catalog-search-pricing';
import type { CatalogSearchPricingResponse } from '@app/catalog-selection-contracts/catalog-search-pricing';
import type { CustomerPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { RequestDeadline } from '@app/core-runtime/execution/request-deadline';
import { CurrentPricingAlternativesRequestSchema } from '@app/pricing-contracts/current-pricing-alternatives';
import { Array as Arr, DateTime, Effect, Layer, Option, Queue, Redacted, Ref, Result, Schema, Struct } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { AdmittedRouteDeadline } from '../../api/ingress/channel-routes.ts';
import { readVerifiedRetailListing } from '../../api/ingress/search-ingress.ts';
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
const actor = { kind: 'PRINCIPAL' as const, principalId: '55555555-5555-4555-8555-555555555555' };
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
const bareId = id(20);
const packId = id(21);
const bareExpiry = '2026-12-01T08:05:00.000Z';
const catalogResponse = verified(
  decodeResponse({
    ...responseWire,
    handoffs: [
      {
        ...bare.handoff,
        completeness: { ...bare.handoff.completeness, nextApplicabilityBoundary: bareExpiry },
        evidence: {
          ...bare.handoff.evidence,
          membership: { ...bare.handoff.evidence.membership, attestationId: bareId },
          validUntil: bareExpiry,
        },
      },
      {
        ...pack.handoff,
        evidence: {
          ...pack.handoff.evidence,
          membership: { ...pack.handoff.evidence.membership, attestationId: packId },
        },
      },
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
const alternatives = catalogResponse.handoffs.map((handoff) => ({
  handoff,
  occurrenceId: handoff.evidence.membership.attestationId,
}));
const priceFor = (occurrenceId: string, index: number, nextApplicabilityBoundary: string) => ({
  amount: index === 0 ? '12.50' : '25.75',
  currencyCode: 'CZK',
  monetaryBoundary: 'PRE_TAX',
  nextApplicabilityBoundary,
  observedAt: operationTime,
  occurrenceId,
});
const prices = alternatives.map(({ occurrenceId }, index) => priceFor(occurrenceId, index, validUntil));
const issued = { ...scope, purchasingContext };
const provideListingDeadline = Effect.provideService(AdmittedRouteDeadline, {
  deadlineMillis: 5000,
  routeKey: 'search.list',
});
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
        )(audience).pipe(
          Effect.tap(() => {
            if (advanceAt === 'workload-rollback') {
              return TestClock.setTime(now - 1);
            }
            return advanceAt === 'workload' ? TestClock.setTime(now + 1000) : Effect.void;
          }),
        ),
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
      provideListingDeadline,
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

it.effect('refuses duplicate original Catalog attestations before any customer or Market delegation', () =>
  Effect.gen(function* duplicateOriginal() {
    const duplicate = verified(
      decodeResponse({
        ...catalogResponse,
        handoffs: catalogResponse.handoffs.map((handoff) => ({
          ...handoff,
          evidence: { ...handoff.evidence, membership: { ...handoff.evidence.membership, attestationId: bareId } },
        })),
      }),
    );
    const { calls, grants, result } = yield* run(issued, undefined, duplicate);
    expect(Option.getOrThrow(Result.getFailure(result))).toMatchObject({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
    expect(grants).toEqual([]);
    expect(calls).toEqual([]);
  }),
);

it.effect('uses one customer context and one customer Pricing grant for the entire exact roster', () =>
  Effect.gen(function* verifyRoster() {
    const { body, calls, grants, result } = yield* run({ ...scope, purchasingContext });
    const verifiedAnswer = Result.getOrThrow(result);
    expect(verifiedAnswer.answer).toStrictEqual({ kind: 'verified', prices });
    expect(verifiedAnswer.retailPricing).toStrictEqual(listing.retailPricing);
    expect(DateTime.formatIso(verifiedAnswer.validUntil)).toBe(validUntil);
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
    const verifiedAnswer = Result.getOrThrow(result);
    expect(verifiedAnswer.listing).toStrictEqual(input);
    expect(verifiedAnswer.answer.prices).toStrictEqual(prices);
  }),
);

it.effect('refuses a backward clock step during Pricing delegation before sending credentials', () =>
  Effect.gen(function* rollback() {
    const { calls, grants, result } = yield* run(issued, undefined, catalogResponse, prices, validUntil, 'rollback');
    expect(grants.at(-1)).toBe('customer:pricing');
    expect(calls).not.toContain('customer:pricing');
    expect(Result.isFailure(result)).toBe(true);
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
      expect(Result.isFailure(result)).toBe(true);
      expect(grants).toStrictEqual(['workload:commerce-customer-context', 'customer:commerce-customer-context']);
    }
    const { result } = yield* run(issued, now + 1000);
    const verifiedAnswer = Result.getOrThrow(result);
    expect(DateTime.toEpochMillis(verifiedAnswer.validUntil)).toBe(now + 1000);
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
      expect(Result.isFailure(result)).toBe(true);
      expect(grants).toStrictEqual(['workload:commerce-customer-context', 'customer:commerce-customer-context']);
    }
  }),
);

it.effect('rejects omitted or substituted occurrences and expired price windows', () =>
  Effect.gen(function* rejectPrices() {
    for (const response of [
      prices.slice(1),
      prices.map((price, index) => (index === 0 ? { ...price, occurrenceId: '' } : price)),
      prices.map((price) => ({ ...price, occurrenceId: bareId })),
      prices.map((price) => Struct.omit(price, ['nextApplicabilityBoundary'])),
      prices.map((price) => ({ ...price, nextApplicabilityBoundary: '2026-12-01T08:01:00.001Z' })),
      prices.map((price) => (price.occurrenceId === bareId ? { ...price, occurrenceId: id(999) } : price)),
      prices.map((price) => ({ ...price, nextApplicabilityBoundary: operationTime })),
    ]) {
      const { grants, result } = yield* run(issued, undefined, catalogResponse, response);
      expect(grants.at(-1)).toBe('customer:pricing');
      expect(Result.isFailure(result)).toBe(true);
    }
  }),
);
it.effect('withholds Pricing credentials for expired Market or unbound earlier Catalog evidence', () =>
  Effect.gen(function* rejectWindows() {
    const expired = yield* run(issued, undefined, catalogResponse, prices, operationTime);
    expect(Result.isFailure(expired.result)).toBe(true);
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
      expect(Result.isFailure(result)).toBe(true);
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
      expect(Result.isFailure(result)).toBe(true);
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
    expect(Result.isSuccess(result)).toBe(true);
    const { purchases } = Schema.decodeUnknownSync(Schema.fromJsonString(CurrentPricingAlternativesRequestSchema))(
      body,
    );
    expect(purchases.every(({ decision }) => decision.currencyCode === currencyCode)).toBe(true);
    expect(Result.isFailure((yield* run(view)).result)).toBe(true);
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
      expect(Result.isFailure(answer.result)).toBe(true);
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
      expect(Result.isFailure(stale.result)).toBe(true);
      expect(stale.calls).toHaveLength(count);
      expect(stale.grants).toHaveLength(count);
    }
    const future = yield* run(fresh, undefined, catalogResponse, currentPrices, validUntil, undefined, listing, later);
    expect(Result.isFailure(future.result)).toBe(true);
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
      expect(Result.isSuccess(answer.result)).toBe(true);
      expect(answer.calls).toHaveLength(3);
    }
  }),
);

it.effect('fences the earlier Catalog basis before grants, at operation and before dispatch', () =>
  Effect.gen(function* basisWindow() {
    const stale = yield* run(issued, undefined, bounded('2026-12-01T08:00:00.000000Z'));
    expect(stale.grants).toStrictEqual([]);
    expect(Result.isFailure(stale.result)).toBe(true);
    const current = bounded('2026-12-01T08:00:01.000000Z');
    expect(Result.isSuccess((yield* run(issued, undefined, current)).result)).toBe(true);
    const late = yield* run(issued, undefined, current, prices, validUntil, 'return');
    expect(late.calls).toContain('customer:pricing');
    expect(Result.isFailure(late.result)).toBe(true);
    for (const audience of ['commerce-customer-context', 'pricing']) {
      const { calls, grants, result } = yield* run(issued, undefined, current, prices, validUntil, audience);
      expect(Result.isFailure(result)).toBe(true);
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
    expect(Result.isFailure((yield* run(issued, undefined, response)).result)).toBe(true);
    const matching = prices
      .map((price, index) => (index === 1 ? { ...price, nextApplicabilityBoundary: early } : price))
      .toReversed();
    const crossed = matching.map((price) => ({
      ...price,
      nextApplicabilityBoundary: price.occurrenceId === bareId ? early : validUntil,
    }));
    expect(Result.isFailure((yield* run(issued, undefined, response, crossed)).result)).toBe(true);
    expect(Result.isSuccess((yield* run(issued, undefined, response, matching)).result)).toBe(true);
  }),
);

it.effect('does not release prices that outlive the issued customer context', () =>
  Effect.gen(function* customerBoundary() {
    const view = { ...issued, validUntil: '2026-12-01T08:00:30.000Z' };
    expect(Result.isFailure((yield* run(view)).result)).toBe(true);
    const earlier = prices.map((price) => ({ ...price, nextApplicabilityBoundary: '2026-12-01T08:00:25.000Z' }));
    expect(Result.isSuccess((yield* run(view, undefined, catalogResponse, earlier)).result)).toBe(true);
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
      expect(Result.isFailure(result)).toBe(true);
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
      expect(Result.isFailure(answer.result)).toBe(true);
      expect(answer.grants).not.toContain('customer:pricing');
    }
    const stale = yield* run(issued, undefined, catalogResponse, prices, validUntil, 'pricing');
    expect(stale.calls).toContain('customer:pricing');
    expect(Result.isFailure(stale.result)).toBe(true);
  }),
);

const isoAfter = (delay: number) => DateTime.formatIso(DateTime.makeUnsafe(now + delay));
const observedPage = (
  at: number,
  expiry: number,
  assessmentDelay = at,
  membershipSeed: number | 'duplicate' = assessmentDelay,
) => {
  const { response } = makeCatalogSearchPricingWire({
    amount: '1',
    assessedAt: DateTime.makeUnsafe(now + assessmentDelay),
    tenantId,
    validUntil: DateTime.makeUnsafe(pricingLeaseEnd(isoAfter(assessmentDelay))),
  });
  const handoffs = response.handoffs.map((handoff, index) => ({
    ...handoff,
    evidence: {
      ...handoff.evidence,
      membership: {
        ...handoff.evidence.membership,
        attestationId: membershipSeed === 'duplicate' ? id(900) : id(20 + membershipSeed + index),
      },
    },
  }));
  const { retailPricing } = pageWire;
  return {
    ...pageWire,
    retailPricing: {
      ...retailPricing,
      catalog: { ...retailPricing.catalog, pricing: { ...response, handoffs } },
      context: {
        ...retailPricing.context,
        evaluatedAt: isoAfter(at),
        nextApplicabilityBoundary: isoAfter(expiry),
      },
      validUntil: isoAfter(expiry),
    },
  };
};
const initialPage = observedPage(0, 25_000);
const renewedPage = observedPage(1000, 15_000);
const pricesForPage = (source: typeof initialPage) =>
  source.retailPricing.catalog.pricing.handoffs.map(({ evidence }, index) =>
    priceFor(evidence.membership.attestationId, index, source.retailPricing.validUntil),
  );
const listingPrices = pricesForPage(initialPage);
const firstProof = 'ccc:discovery:v1:0123456789abcdef.0123456789abcdef01234567';
const secondProof = 'ccc:discovery:v1:9876543210abcdef.9876543210abcdef01234567';
const proofPath = '/commerce-customer-context-api/reads/issue-storefront-discovery-proof';
const searchPath = '/commerce-search-api/reads/storefront-product-search';
const listingGrants = [
  'customer:commerce-customer-context',
  'workload:commerce-search',
  'workload:commerce-customer-context',
  'customer:commerce-customer-context',
  'customer:pricing',
  'customer:commerce-customer-context',
  'workload:commerce-search',
];
const listingDelegate =
  (grants: Ref.Ref<readonly string[]>, deadlines: Ref.Ref<readonly Option.Option<number>[]>, kind: string) =>
  (audience: string) =>
    Effect.gen(function* issueGrant() {
      const deadline = yield* RequestDeadline;
      yield* Ref.update(deadlines, (prior) => [...prior, deadline]);
      return yield* Ref.modify(grants, (prior) => {
        const token = `${kind}:${audience}:${prior.length}`;
        return [
          {
            apiBaseUrl: new URL(`https://owner.example.test/${audience}-api`),
            authorization: Redacted.make(token),
            compositionRevision: 'revision-1',
          },
          [...prior, token],
        ];
      });
    });

const verifyListing = (
  recheck: typeof renewedPage | 'denied' = renewedPage,
  expire = false,
  mismatch?: {
    readonly page: object;
    readonly request: { readonly sort: 'TITLE_ASC' } | { readonly facets: true } | { readonly limit: 1 };
  },
  proofAt = 1000,
  receiptAt = expire ? 2000 : proofAt,
  {
    discovery = initialPage,
    rejectedPrices,
  }: { readonly discovery?: typeof initialPage; readonly rejectedPrices?: typeof listingPrices } = {},
) =>
  Effect.gen(function* verifyListingRead() {
    yield* TestClock.setTime(now);
    const grants = yield* Ref.make<readonly string[]>([]);
    const deadlines = yield* Ref.make<readonly Option.Option<number>[]>([]);
    const first = mismatch?.page ?? discovery;
    decodePage(first);
    if (recheck !== 'denied') {
      decodePage(recheck);
    }
    const channel: StorefrontCustomerChannelContext = {
      channel: 'B2C',
      correlationId: 'listing',
      customer: { delegate: listingDelegate(grants, deadlines, 'customer') },
      delegate: listingDelegate(grants, deadlines, 'workload'),
      refuse: (cause) => makeStorefrontProblem(cause, 'listing').pipe(Effect.flatMap(Effect.fail)),
      sellingLegalEntityId,
      startedAtMillis: now,
      storefrontAppId: 'shop',
      tenantId,
    };
    const proof = (discoveryProof: string) => ({
      discoveryProof,
      expiresAt: isoAfter(discoveryProof === firstProof ? 30_000 : 20_000),
      outcome: 'ISSUED',
    });
    const script = [
      [proofPath, proof(firstProof)],
      [searchPath, first],
      [
        '/commerce-customer-context-api/reads/storefront-purchasing-context',
        Schema.decodeUnknownSync(StorefrontPurchasingContextViewSchema)({ ...scope, marketContextRef: 'market' }),
      ],
      [
        '/commerce-customer-context-api/reads/customer-purchasing-context',
        Schema.decodeUnknownSync(CustomerPurchasingContextViewSchema)(issued),
      ],
      [
        '/pricing-api/reads/current-pricing-alternatives',
        {
          kind: 'verified',
          prices: expire
            ? pricesForPage(discovery).map((price) => ({
                ...price,
                nextApplicabilityBoundary: DateTime.formatIso(DateTime.makeUnsafe(now + 2000)),
              }))
            : (rejectedPrices ?? pricesForPage(discovery).toReversed()),
        },
      ],
      [proofPath, recheck === 'denied' ? { outcome: 'DENIED' } : proof(secondProof)],
      [searchPath, recheck],
    ] as const;
    const requests = yield* Queue.unbounded<Request>();
    const returning = yield* Queue.unbounded<() => void>();
    yield* Effect.forEach((delay: number) =>
      Queue.take(returning).pipe(
        Effect.flatMap((resume) => TestClock.setTime(now + delay).pipe(Effect.andThen(Effect.sync(resume)))),
      ),
    )(receiptAt === proofAt ? [proofAt] : [proofAt, receiptAt]).pipe(Effect.forkScoped);
    let index = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      Queue.offerUnsafe(requests, request);
      const step = script[index];
      index += 1;
      if (step === undefined || new URL(request.url).pathname !== step[0]) {
        return new Response(null, { status: 404 });
      }
      if (index === 6 || (receiptAt !== proofAt && index === 7)) {
        const resumed = Promise.withResolvers<null>();
        Queue.offerUnsafe(returning, () => resumed.resolve(null));
        await resumed.promise;
      }
      return Response.json(step[1]);
    };
    const result = yield* readVerifiedRetailListing(
      { locale: languageTag, query: 'drill', retail, ...mismatch?.request },
      channel,
      DateTime.toEpochMillis(DateTime.makeUnsafe(validUntil)),
    ).pipe(
      Effect.updateService(RequestDeadline, () => Option.some(now + 40_000)),
      provideListingDeadline,
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
      Effect.result,
    );
    const sent = yield* Queue.clear(requests);
    const recheckEnd = recheck === 'denied' ? listingGrants.length - 1 : listingGrants.length;
    const pricingEnd = rejectedPrices === undefined ? recheckEnd : 5;
    const expected = listingGrants
      .slice(0, mismatch === undefined ? pricingEnd : 2)
      .map((grant, position) => `${grant}:${position}`);
    expect(yield* Ref.get(grants)).toStrictEqual(expected);
    expect(sent.map((request) => request.headers.get('authorization'))).toStrictEqual(expected);
    const bodies = yield* Effect.forEach((request: Request) => Effect.promise(() => request.json()))(sent);
    return { bodies, deadlines: yield* Ref.get(deadlines), result };
  });

it.effect('reissues discovery and repeats one-unit Search after pricing the original roster once', () =>
  Effect.gen(function* renewedEvidence() {
    const { bodies, deadlines, result } = yield* verifyListing();
    expect([deadlines[0], deadlines[1], deadlines[5], deadlines[6]]).toStrictEqual(
      [40_000, 30_000, 25_000, 20_000].map((delay) => Option.some(now + delay)),
    );
    const discovery = { ...retail, channel: 'B2C', languageTag, storefrontAppId: 'shop', tenantId };
    const search = (discoveryProof: string) => ({
      languageTag,
      query: 'drill',
      retail: { discoveryProof, marketId, pricing: 'one_unit' },
    });
    const purchases = initialPage.retailPricing.catalog.pricing.handoffs.map((catalog) => ({
      decision: {
        commercialScope: { channelId: 'B2C', marketId, sellingLegalEntityId },
        currencyCode: 'CZK',
        lines: [
          {
            catalog,
            occurrenceId: catalog.evidence.membership.attestationId,
            pricingBasis: { quantity: '1', unitRef },
          },
        ],
        monetaryBoundary: 'PRE_TAX',
        operationTime,
        purchasingContext,
        tenantId,
      },
      subject: purchasingContext.subject,
    }));
    expect(bodies).toStrictEqual([
      discovery,
      search(firstProof),
      { channel: 'B2C', marketId },
      { marketContextRef: 'market', subject: { kind: 'RETAIL', profileId } },
      { purchases },
      discovery,
      search(secondProof),
    ]);
    const verifiedAnswer = Result.getOrThrow(result);
    expect(verifiedAnswer.answer).toStrictEqual({ kind: 'verified', prices: listingPrices.toReversed() });
    expect(verifiedAnswer.pairs).toStrictEqual([
      { price: listingPrices[0], purchase: purchases[0] },
      { price: listingPrices[1], purchase: purchases[1] },
    ]);
    expect(verifiedAnswer.listing.products).toStrictEqual(listing.products);
    expect(DateTime.formatIso(verifiedAnswer.validUntil)).toBe(isoAfter(15_000));
  }),
);

const unavailableListing = { code: 'CUSTOMER_DATA_UNAVAILABLE' };

it.effect('refuses verified prices from another simultaneous discovery but accepts reordered matching prices', () =>
  Effect.gen(function* crossRequest() {
    const discovery = observedPage(0, 25_000, 0, 2000);
    const { result } = yield* verifyListing(renewedPage, false, undefined, 1000, 1000, {
      discovery,
      rejectedPrices: listingPrices.toReversed(),
    });
    const failure = Option.getOrThrow(Result.getFailure(result));
    expect(failure).toMatchObject(unavailableListing);
    for (const { occurrenceId } of [...pricesForPage(discovery), ...listingPrices]) {
      expect(JSON.stringify(failure)).not.toContain(occurrenceId);
    }
    const matching = Result.getOrThrow(
      (yield* verifyListing(renewedPage, false, undefined, 1000, 1000, { discovery })).result,
    );
    expect(matching.pairs.map(({ price }) => price.amount)).toStrictEqual(['12.50', '25.75']);
  }),
);

it.effect('stops before renewed discovery for malformed or unknown Pricing occurrences', () =>
  Effect.gen(function* invalidOccurrences() {
    for (const occurrenceId of ['', id(999)]) {
      const response = listingPrices
        .toReversed()
        .map((price, index) => (index === 0 ? { ...price, occurrenceId } : price));
      const { result } = yield* verifyListing(renewedPage, false, undefined, 1000, 1000, { rejectedPrices: response });
      expect(Option.getOrThrow(Result.getFailure(result))).toMatchObject(unavailableListing);
    }
  }),
);

it.effect('maps Market cutoff and rollback during delegation or transport to customer data unavailable', () =>
  Effect.gen(function* marketWindow() {
    for (const stage of ['workload', 'workload-rollback', 'market-return']) {
      const answer = yield* run(issued, now + 1000, catalogResponse, prices, validUntil, stage);
      expect(Option.getOrThrow(Result.getFailure(answer.result))).toMatchObject(unavailableListing);
      expect(answer.grants).toStrictEqual(['workload:commerce-customer-context']);
      expect(answer.calls).toStrictEqual(stage === 'market-return' ? answer.grants : []);
    }
  }),
);

it.effect('requires fresh membership IDs even when both Search observations share a millisecond', () =>
  Effect.gen(function* sameMillisecond() {
    const replay = observedPage(0, 15_000);
    const fresh = observedPage(0, 15_000, 0, 1000);
    const duplicate = observedPage(0, 15_000, 0, 'duplicate');
    expect(
      Option.getOrThrow(Result.getFailure((yield* verifyListing(duplicate, false, undefined, 0)).result)),
    ).toMatchObject(unavailableListing);
    expect(
      Option.getOrThrow(Result.getFailure((yield* verifyListing(replay, false, undefined, 0)).result)),
    ).toMatchObject(unavailableListing);
    expect(Result.isSuccess((yield* verifyListing(fresh, false, undefined, 0)).result)).toBe(true);
  }),
);

it.effect('accepts a Catalog assessment at renewed Search receipt but not one millisecond later', () =>
  Effect.gen(function* futureAssessment() {
    const future = observedPage(1000, 15_000, 1001);
    expect(Option.getOrThrow(Result.getFailure((yield* verifyListing(future)).result))).toMatchObject(
      unavailableListing,
    );
    expect(Result.isSuccess((yield* verifyListing(future, false, undefined, 1000, 1001)).result)).toBe(true);
  }),
);

it.effect('withholds computed prices when renewed discovery is denied or listing evidence changes', () =>
  Effect.gen(function* withheld() {
    const { products, retailPricing } = renewedPage;
    const { catalog, context } = retailPricing;
    const handoffs = catalog.pricing.handoffs.map((handoff) => ({
      ...handoff,
      completeness: { ...handoff.completeness, ownerRevision: 'r2' },
      ownerRevision: 'r2',
    }));
    for (const recheck of [
      {
        ...renewedPage,
        retailPricing: { ...retailPricing, catalog: { ...catalog, pricing: { ...catalog.pricing, handoffs } } },
      },
      { ...renewedPage, retailPricing: { ...retailPricing, catalog: initialPage.retailPricing.catalog } },
      {
        ...renewedPage,
        retailPricing: { ...retailPricing, context: { ...context, nextApplicabilityBoundary: isoAfter(21_000) } },
      },
      { ...renewedPage, retailPricing: { ...retailPricing, publication: 'c'.repeat(64) } },
      { ...renewedPage, retailPricing: { ...retailPricing, context: { ...context, principalId: id(15) } } },
      {
        ...renewedPage,
        retailPricing: {
          ...retailPricing,
          context: { ...context, subject: { ...context.subject, bindingId: id(16) } },
        },
      },
      {
        ...renewedPage,
        products: { ...products, hits: products.hits.map((hit) => ({ ...hit, title: 'Different drill' })) },
      },
    ]) {
      expect(Option.getOrThrow(Result.getFailure((yield* verifyListing(recheck)).result))).toMatchObject(
        unavailableListing,
      );
    }
    expect(Option.getOrThrow(Result.getFailure((yield* verifyListing('denied')).result))).toMatchObject({
      code: 'PROFILE_ACCESS_DENIED',
    });
    expect(Option.getOrThrow(Result.getFailure((yield* verifyListing(renewedPage, true)).result))).toMatchObject(
      unavailableListing,
    );
  }),
);

it.effect('rejects wrong sort, missing facets and oversized results before Pricing', () =>
  Effect.gen(function* wrongPage() {
    const { products, retailPricing } = initialPage;
    const { catalog } = retailPricing;
    const second = { ...productRef, resourceId: id(40) };
    const roster = [group, { ...group, productRef: second, selections: [] }];
    const oversized = {
      ...initialPage,
      products: {
        hits: [
          ...products.hits,
          ...products.hits.map((hit) => ({ ...hit, identity: { ...hit.identity, productRef: second } })),
        ],
        total: { kind: 'exact', value: 2 },
      },
      retailPricing: {
        ...retailPricing,
        catalog: {
          ...catalog,
          pricing: { ...catalog.pricing, products: roster },
          selections: { ...catalog.selections, products: roster },
        },
      },
    };
    for (const mismatch of [
      { page: initialPage, request: { sort: 'TITLE_ASC' } },
      { page: initialPage, request: { facets: true } },
      { page: oversized, request: { limit: 1 } },
    ] as const) {
      expect(
        Option.getOrThrow(Result.getFailure((yield* verifyListing(renewedPage, false, mismatch)).result)),
      ).toMatchObject(unavailableListing);
    }
  }),
);
