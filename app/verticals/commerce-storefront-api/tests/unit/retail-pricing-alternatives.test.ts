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
import type { StorefrontProductSearchRequest } from '@app/commerce-storefront-api-contracts/search';
import { RequestDeadline } from '@app/core-runtime/execution/request-deadline';
import { CurrentPricingAlternativesRequestSchema } from '@app/pricing-contracts/current-pricing-alternatives';
import {
  Array as Arr,
  Clock,
  DateTime,
  Effect,
  Exit,
  Option,
  Order,
  Queue,
  Redacted,
  Ref,
  Result,
  Schema,
  Struct,
  Tracer,
} from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { ChannelRequestState } from '../../api/ingress/channel-request-state.ts';
import { answeredOutcome, ownerFactsOf } from '../../api/ingress/channel-telemetry.ts';
import type { OwnerTrail } from '../../api/ingress/channel-telemetry.ts';
import { AdmittedRouteDeadline } from '../../api/ingress/channel-routes.ts';
import { answerSearchList, readVerifiedRetailListing } from '../../api/ingress/search-ingress.ts';
import { RetailReadWindow } from '../../api/ingress/discovery-transport.ts';
import {
  customerPriceContext,
  PRICING_ANSWER_RESERVE_MILLIS,
  readRetailPricingAlternatives,
} from '../../api/ingress/retail-pricing-alternatives.ts';

/** What Search states of every listing: the storefront's price policy and the orders it offers this question. */
const searchOffer = { metricScope: 'MATCHING_SELECTIONS', sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'] };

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
  optionRef,
  pack,
  productRef,
  response: responseWire,
  unitRef,
  variantRef,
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
  ...searchOffer,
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
    // Every selection of the Drill is relevant, as under PRODUCT_LEVEL: it shows and is ordered by all of them.
    priceCohorts: [{ productRef, selections: group.selections.map(({ selection }) => selection) }],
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
  maxOwnerAttempts: 8,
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
  noApplicablePrice: readonly string[] = [],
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
      [
        '/pricing-api/reads/current-pricing-alternatives',
        Response.json({ kind: 'verified', noApplicablePrice, prices: responsePrices }),
      ],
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
    const window = new RetailReadWindow(channel.startedAtMillis, finishBy);
    // Search answered this listing in an exchange of the same read: the owners' clock stands where this one does.
    window.dispatchedAt = now;
    window.receivedAt = now;
    window.observed(DateTime.makeUnsafe(now));
    const result = yield* readRetailPricingAlternatives(
      channel,
      pageInput,
      retail,
      languageTag,
      window,
      customerPriceContext(channel, retail, window),
    ).pipe(provideListingDeadline, Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.result);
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
    expect(verifiedAnswer.answer).toStrictEqual({ kind: 'verified', noApplicablePrice: [], prices });
    expect(verifiedAnswer.retailPricing).toStrictEqual(listing.retailPricing);
    expect(DateTime.formatIso(verifiedAnswer.validUntil)).toBe(validUntil);
    expect(grants).toStrictEqual([
      'workload:commerce-customer-context',
      'customer:commerce-customer-context',
      'customer:pricing',
    ]);
    expect(calls).toStrictEqual(grants);
    const { purchases } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(CurrentPricingAlternativesRequestSchema),
    )(body);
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

const emptyRef = { ...productRef, resourceId: id(20) };
const emptyProductFirst = (source: typeof pageWire | typeof initialPage) => {
  const products = [group, { productRef: emptyRef, productRevision: 1, selections: [] }];
  const { retailPricing } = source;
  const { catalog } = retailPricing;
  return {
    ...source,
    products: {
      hits: [
        { ...source.products.hits[0], identity: { kind: 'product', productRef: emptyRef }, title: 'Saw' },
        ...source.products.hits,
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
      // The Saw has no selection Catalog hands over for pricing, so it has no relevant one either.
      priceCohorts: [...retailPricing.priceCohorts, { productRef: emptyRef, selections: [] }],
    },
  };
};

it.effect('prices the Catalog roster even when Search ranks the product without selections first', () =>
  Effect.gen(function* reverseRank() {
    const input = decodePage(emptyProductFirst(pageWire));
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
      { ...issued, operationTime: '2026-12-01T07:59:59.998Z' },
      { ...issued, operationTime: '2026-12-01T08:00:00.002Z' },
      { ...issued, validUntil: '2026-12-01T08:01:00.001Z' },
    ]) {
      const { grants, result } = yield* run(view);
      expect(Result.isFailure(result)).toBe(true);
      expect(grants).toStrictEqual(['workload:commerce-customer-context', 'customer:commerce-customer-context']);
    }
    const { result } = yield* run(issued, now + 1000);
    const verifiedAnswer = Result.getOrThrow(result);
    // The prices end where their owners said; the shorter budget of the read ends the read, not them.
    expect(DateTime.formatIso(verifiedAnswer.validUntil)).toBe(validUntil);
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
    const { purchases } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(CurrentPricingAlternativesRequestSchema),
    )(body);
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
/** The storefront context is asked beside the first Search, which is asked as soon as the proof is issued. */
const listingGrants = [
  'customer:commerce-customer-context',
  'workload:commerce-customer-context',
  'workload:commerce-search',
  'customer:commerce-customer-context',
  'customer:pricing',
  'customer:commerce-customer-context',
  'workload:commerce-search',
];
const listingDelegate =
  (
    grants: Ref.Ref<readonly string[]>,
    deadlines: Ref.Ref<readonly Option.Option<number>[]>,
    owners: Ref.Ref<OwnerTrail>,
    kind: string,
  ) =>
  (audience: string) =>
    Effect.gen(function* issueGrant() {
      const deadline = yield* RequestDeadline;
      yield* Ref.update(deadlines, (prior) => [...prior, deadline]);
      yield* Ref.update(owners, (trail) => ({ ...trail, called: [...trail.called, audience] }));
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

const exactVariant = { kind: 'variant', variantRef } as const;
const exactPackage = { kind: 'package_option', packageDefinitionRef: optionRef, variantRef } as const;
type ListingTarget =
  | typeof exactVariant
  | typeof exactPackage
  | 'empty_first'
  | 'matching_bare'
  | 'price_desc'
  | 'price_desc_drill';
/** Search names each roster Product's relevant selections for a price order, by default with the unpriced Saw first. */
const priceOrdered = (source: typeof initialPage, withSaw = true) => {
  const ranked = withSaw ? emptyProductFirst(source) : source;
  const { retailPricing } = ranked;
  const priceCohorts = retailPricing.catalog.selections.products.map((product) => ({
    productRef: product.productRef,
    selections: product.selections.map(({ selection }) => selection),
  }));
  return { ...ranked, appliedSort: 'PRICE_DESC', retailPricing: { ...retailPricing, priceCohorts } };
};
const targetedPage = (source: typeof initialPage, exactTarget?: ListingTarget) => {
  if (exactTarget === undefined) {
    return source;
  }
  if (exactTarget === 'empty_first') {
    return emptyProductFirst(source);
  }
  if (exactTarget === 'price_desc' || exactTarget === 'price_desc_drill') {
    return priceOrdered(source, exactTarget === 'price_desc');
  }
  if (exactTarget === 'matching_bare') {
    // MATCHING_SELECTIONS: only the bare Variant matched, so the package is no relevant selection of the Drill.
    const ordered = priceOrdered(source, false);
    const [cohort] = ordered.retailPricing.priceCohorts;
    const selections = cohort === undefined ? [] : cohort.selections.filter((choice) => !('packageOption' in choice));
    return {
      ...ordered,
      retailPricing: { ...ordered.retailPricing, priceCohorts: [{ productRef, selections }] },
    };
  }
  const hits = source.products.hits.map((hit) => ({
    ...hit,
    exactTarget,
    matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: exactTarget }],
  }));
  return { ...source, products: { ...source.products, hits } };
};

/** Pricing's answer for the discovered roster: each price, except those proven absent, rejected or expiring early. */
const pricingAnswer = (
  discovery: typeof initialPage,
  {
    absent,
    expire,
    rejectedPrices,
  }: {
    readonly absent: readonly string[];
    readonly expire: boolean;
    readonly rejectedPrices: typeof listingPrices | undefined;
  },
) => {
  const answered = pricesForPage(discovery);
  const released = answered.filter(({ occurrenceId }) => !absent.includes(occurrenceId));
  const expiring = released.map((price) => ({
    ...price,
    nextApplicabilityBoundary: DateTime.formatIso(DateTime.makeUnsafe(now + 2000)),
  }));
  // An absence holds from its own proof until its own boundary, exactly as the price it stands in for would.
  const noApplicablePrice = answered
    .filter(({ occurrenceId }) => absent.includes(occurrenceId))
    .map(({ nextApplicabilityBoundary, observedAt, occurrenceId }) => ({
      nextApplicabilityBoundary,
      observedAt,
      occurrenceId,
    }));
  return {
    kind: 'verified',
    noApplicablePrice,
    prices: expire ? expiring : (rejectedPrices ?? released.toReversed()),
  } as const;
};

type ListingOverrides = { readonly sort: 'TITLE_ASC' } | { readonly facets: true } | { readonly limit: 1 };
const listingFixture = <A, E, R>(
  read: (channel: StorefrontCustomerChannelContext, overrides?: ListingOverrides) => Effect.Effect<A, E, R>,
  target?: ListingTarget,
) =>
  Effect.fnUntraced(function* verifyListingRead(
    recheck: typeof renewedPage | 'denied' | 'replay' = renewedPage,
    {
      absent = [],
      discovery = initialPage,
      expire = false,
      mismatch,
      proofAt = 1000,
      receiptAt = expire ? 2000 : proofAt,
      rejectedPrices,
    }: {
      /** Occurrences Pricing proves have no applicable price for this customer. */
      readonly absent?: readonly string[];
      readonly discovery?: typeof initialPage;
      readonly expire?: boolean;
      readonly mismatch?: { readonly page: object; readonly request: ListingOverrides };
      readonly proofAt?: number;
      readonly receiptAt?: number;
      readonly rejectedPrices?: typeof listingPrices;
    } = {},
  ) {
    yield* TestClock.setTime(now);
    const grants = yield* Ref.make<readonly string[]>([]);
    const deadlines = yield* Ref.make<readonly Option.Option<number>[]>([]);
    const first = mismatch?.page ?? targetedPage(discovery, target);
    const second = recheck === 'denied' || recheck === 'replay' ? undefined : targetedPage(recheck, target);
    const owners = yield* Ref.make<OwnerTrail>({ called: [] });
    decodePage(first);
    if (second !== undefined) {
      decodePage(second);
    }
    const channel: StorefrontCustomerChannelContext = {
      channel: 'B2C',
      correlationId: 'listing',
      customer: { delegate: listingDelegate(grants, deadlines, owners, 'customer') },
      delegate: listingDelegate(grants, deadlines, owners, 'workload'),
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
    const renewedProof = () =>
      recheck === 'denied' ? { outcome: 'DENIED' } : proof(recheck === 'replay' ? firstProof : secondProof);
    const proofAnswers = [proof(firstProof), renewedProof()];
    const searchAnswers = [first, second];
    const contextAndPrices = new Map<string, unknown>([
      [
        '/commerce-customer-context-api/reads/storefront-purchasing-context',
        yield* Schema.decodeUnknownEffect(StorefrontPurchasingContextViewSchema)({
          ...scope,
          marketContextRef: 'market',
        }),
      ],
      [
        '/commerce-customer-context-api/reads/customer-purchasing-context',
        yield* Schema.decodeUnknownEffect(CustomerPurchasingContextViewSchema)(issued),
      ],
      ['/pricing-api/reads/current-pricing-alternatives', pricingAnswer(discovery, { absent, expire, rejectedPrices })],
    ]);
    const requests = yield* Queue.unbounded<Request>();
    const returning = yield* Queue.unbounded<() => void>();
    yield* Effect.forEach((delay: number) =>
      Queue.take(returning).pipe(
        Effect.flatMap((resume) => TestClock.setTime(now + delay).pipe(Effect.andThen(Effect.sync(resume)))),
      ),
    )(receiptAt === proofAt ? [proofAt] : [proofAt, receiptAt]).pipe(Effect.forkScoped);
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      Queue.offerUnsafe(requests, request);
      const { pathname } = new URL(request.url);
      const scripted = new Map<string, unknown[]>([
        [proofPath, proofAnswers],
        [searchPath, searchAnswers],
      ]).get(pathname);
      const answer = scripted === undefined ? contextAndPrices.get(pathname) : scripted.shift();
      if (answer === undefined) {
        return new Response(null, { status: 404 });
      }
      // Only the renewed observation is delayed.
      if (scripted?.length === 0 && (pathname === proofPath || receiptAt !== proofAt)) {
        const resumed = Promise.withResolvers<null>();
        Queue.offerUnsafe(returning, () => resumed.resolve(null));
        await resumed.promise;
      }
      return Response.json(answer);
    };
    const state = ChannelRequestState.of({
      answered: yield* Ref.make(answeredOutcome({})),
      owners,
    });
    const result = yield* read(channel, mismatch?.request).pipe(
      Effect.provideService(ChannelRequestState, state),
      Effect.updateService(RequestDeadline, () => Option.some(now + 40_000)),
      provideListingDeadline,
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.result,
    );
    const sent = yield* Queue.clear(requests);
    const recheckEnd = second === undefined ? listingGrants.length - 1 : listingGrants.length;
    const pricingEnd = rejectedPrices === undefined ? recheckEnd : 5;
    const expected = listingGrants.slice(0, pricingEnd).map((grant, position) => `${grant}:${position}`);
    const taken = yield* Ref.get(grants);
    if (mismatch === undefined) {
      expect(taken).toStrictEqual(expected);
      expect(sent.map((request) => request.headers.get('authorization'))).toStrictEqual(expected);
    } else {
      // A page that needs no price: at most the context begun beside Search was asked, never Pricing or a renewal.
      expect(taken).toStrictEqual(expected.slice(0, taken.length));
      expect(taken.length === 3 || taken.length === 4).toBe(true);
    }
    const bodies = yield* Effect.forEach((request: Request) => Effect.promise(() => request.json()))(sent);
    return { bodies, deadlines: yield* Ref.get(deadlines), result, trail: yield* Ref.get(owners) };
  });

const listingPayload = { locale: languageTag, query: 'drill', retail };
const verifyListing = listingFixture((channel, overrides) =>
  readVerifiedRetailListing(
    { ...listingPayload, ...overrides },
    channel,
    DateTime.toEpochMillis(DateTime.makeUnsafe(validUntil)),
    () => Effect.void,
  ),
);
const askForPrices = (channel: StorefrontCustomerChannelContext) =>
  answerSearchList({ payload: { ...listingPayload, retail: { ...retail, pricing: 'one_unit' } } }, channel);
const customerListing = (target?: ListingTarget) => listingFixture(askForPrices, target);
const verifyCustomerListing = customerListing();

const displayed = {
  authority: 'DISPLAY_ONLY',
  currencyCode: 'CZK',
  evaluatedAt: operationTime,
  outcome: 'PRICED',
  quantity: '1',
  taxBasis: 'PRE_TAX',
  unitId: unitRef.resourceId,
  variantId: variantRef.resourceId,
};

it.effect('releases only customer fields and pairs reversed prices with the bare Variant and package', () =>
  Effect.gen(function* customerPrices() {
    const { deadlines, result } = yield* customerListing('empty_first')();
    // Pricing's grant gets its own share of the deadline, short of the time it takes to answer without prices.
    expect(deadlines).toStrictEqual(
      listingGrants.map((grant) =>
        Option.some(now + 5000 - (grant === 'customer:pricing' ? PRICING_ANSWER_RESERVE_MILLIS : 0)),
      ),
    );
    expect(Result.getOrThrow(result)).toStrictEqual({
      items: [
        {
          link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
          matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
          name: 'Saw',
          prices: [],
          productId: emptyRef.resourceId,
        },
        {
          link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
          matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
          name: 'Drill',
          prices: [
            { ...displayed, amount: '12.50' },
            { ...displayed, amount: '25.75', packageId: optionRef.resourceId },
          ],
          productId: productRef.resourceId,
        },
      ],
      sort: 'RELEVANCE',
      ...searchOffer,
      state: 'results',
      total: 2,
    });
  }),
);

const askForPriceOrder = (channel: StorefrontCustomerChannelContext) =>
  answerSearchList(
    { payload: { ...listingPayload, retail: { ...retail, pricing: 'one_unit' }, sort: 'PRICE_DESC' } },
    channel,
  );
interface SearchedProducts {
  readonly hits: readonly unknown[];
  readonly next?: string;
  readonly total: { readonly kind: 'exact'; readonly value: number };
}
const searchedPage = (products: SearchedProducts) => ({
  appliedSort: 'RELEVANCE',
  ...searchOffer,
  products,
  state: 'results',
});

it.effect('orders by the cohort Search named only after Pricing released every price, unpriced last', () =>
  Effect.gen(function* priceOrder() {
    const { result } = yield* listingFixture(askForPriceOrder, 'price_desc')();
    // Search ranked the Saw first; its relevant selections have no price, so it goes last.
    expect(Result.getOrThrow(result)).toMatchObject({
      items: [
        { name: 'Drill', prices: [{ amount: '12.50' }, { amount: '25.75' }] },
        { name: 'Saw', prices: [] },
      ],
      sort: 'PRICE_DESC',
      ...searchOffer,
      total: 2,
    });
  }),
);

it.effect('answers a verified empty priced listing as no results and too many matches as a declared refusal', () =>
  Effect.gen(function* unpricedAnswers() {
    const { hits } = pageWire.products;
    const empty = yield* verifyCustomerListing(renewedPage, {
      mismatch: { page: searchedPage({ hits: [], total: { kind: 'exact', value: 0 } }), request: { limit: 1 } },
    });
    expect(Result.getOrThrow(empty.result)).toStrictEqual({
      items: [],
      ...searchOffer,
      sort: 'RELEVANCE',
      state: 'results',
      total: 0,
    });
    const complete = searchedPage({ hits, total: { kind: 'exact', value: hits.length } });
    for (const tooLarge of [
      searchedPage({ hits, next: 'more', total: { kind: 'exact', value: 2 } }),
      searchedPage({ hits, total: { kind: 'exact', value: 30 } }),
      // Catalog verified more selections than one priced batch holds: as final as too many matches, never an outage.
      { ...complete, retailPricingDeclined: 'TOO_MANY_SELECTIONS' },
    ]) {
      const broad = yield* verifyCustomerListing(renewedPage, {
        mismatch: { page: tooLarge, request: { limit: 1 } },
      });
      expect(Option.getOrThrow(Result.getFailure(broad.result))).toMatchObject({ code: 'REQUEST_TOO_LARGE' });
    }
    // The same complete page without prices and without Catalog's statement is no answer Search may give.
    const unstated = yield* verifyCustomerListing(renewedPage, { mismatch: { page: complete, request: { limit: 1 } } });
    expect(Option.getOrThrow(Result.getFailure(unstated.result))).toMatchObject({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }),
);

it.effect('reissues discovery and repeats one-unit Search after pricing the original roster once', () =>
  Effect.gen(function* renewedEvidence() {
    const { bodies, deadlines, result } = yield* verifyListing();
    expect([deadlines[0], deadlines[1], deadlines[5], deadlines[6]]).toStrictEqual(
      // The proof's end is an owner's time, which bounds the read once Search has named the owners' instant.
      [40_000, 40_000, 25_000, 20_000].map((delay) => Option.some(now + delay)),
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
      { channel: 'B2C', marketId },
      search(firstProof),
      { marketContextRef: 'market', subject: { kind: 'RETAIL', profileId } },
      { purchases },
      discovery,
      search(secondProof),
    ]);
    const verifiedAnswer = Result.getOrThrow(result);
    if (verifiedAnswer.kind !== 'priced') {
      throw new Error('Expected a priced listing');
    }
    expect(verifiedAnswer.answer).toStrictEqual({
      kind: 'verified',
      noApplicablePrice: [],
      prices: listingPrices.toReversed(),
    });
    expect(verifiedAnswer.pairs).toStrictEqual([
      { price: listingPrices[0], purchase: purchases[0] },
      { price: listingPrices[1], purchase: purchases[1] },
    ]);
    expect(verifiedAnswer.listing.products).toStrictEqual(listing.products);
    expect(verifiedAnswer.window.until).toBe(now + 15_000);
  }),
);

const unavailableListing = { code: 'CUSTOMER_DATA_UNAVAILABLE' };
/** The verified page as the customer gets it when Pricing released no price: the same Product, none of its prices. */
const pricesUnavailable = {
  items: [
    {
      link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
      matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
      name: 'Drill',
      productId: productRef.resourceId,
    },
  ],
  pricing: { state: 'unavailable' },
  sort: 'RELEVANCE',
  ...searchOffer,
  state: 'results',
  total: 1,
};

it.effect(
  'answers prices from another simultaneous discovery as unavailable but accepts reordered matching prices',
  () =>
    Effect.gen(function* crossRequest() {
      const discovery = observedPage(0, 25_000, 0, 2000);
      const foreign = yield* verifyCustomerListing(renewedPage, {
        discovery,
        rejectedPrices: listingPrices.toReversed(),
      });
      const degraded = Result.getOrThrow(foreign.result);
      expect(degraded).toStrictEqual(pricesUnavailable);
      const matching = Result.getOrThrow((yield* verifyCustomerListing(renewedPage, { discovery })).result);
      expect(matching.state === 'results' ? matching.items[0]?.prices : undefined).toStrictEqual([
        { ...displayed, amount: '12.50' },
        { ...displayed, amount: '25.75', packageId: optionRef.resourceId },
      ]);
      for (const { occurrenceId } of [...listingPrices, ...pricesForPage(discovery), ...pricesForPage(renewedPage)]) {
        expect(JSON.stringify({ degraded, matching })).not.toContain(occurrenceId);
      }
    }),
);

it.effect('returns only the exact bare Variant or package price after renewal', () =>
  Effect.gen(function* exactPrices() {
    for (const [target, expected] of [
      [exactVariant, { ...displayed, amount: '12.50' }],
      [exactPackage, { ...displayed, amount: '25.75', packageId: optionRef.resourceId }],
    ] as const) {
      const { result } = yield* customerListing(target)();
      const answer = Result.getOrThrow(result);
      expect(answer.state === 'results' ? answer.items[0]?.prices : undefined).toStrictEqual([expected]);
    }
  }),
);

const occurrenceAt = (index: number) => {
  const price = listingPrices[index];
  if (price === undefined) {
    throw new Error('Expected a priced listing occurrence');
  }
  return price.occurrenceId;
};
const bareOccurrence = occurrenceAt(0);
const packOccurrence = occurrenceAt(1);
const drillItem = {
  link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
  matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
  name: 'Drill',
  productId: productRef.resourceId,
} as const;
const sawItem = { ...drillItem, name: 'Saw', productId: emptyRef.resourceId } as const;

it.effect('answers a choice Pricing proved has no price without it, beside the priced one, never as zero', () =>
  Effect.gen(function* oneWithoutPrice() {
    const { result, trail } = yield* customerListing('empty_first')(renewedPage, { absent: [packOccurrence] });
    // A proven absence is an answer: the renewed observation runs, and the page states no Pricing gap.
    expect(trail.called.filter((audience) => audience === 'commerce-search')).toHaveLength(2);
    expect(Result.getOrThrow(result)).toStrictEqual({
      items: [
        { ...sawItem, prices: [] },
        { ...drillItem, prices: [{ ...displayed, amount: '12.50' }] },
      ],
      sort: 'RELEVANCE',
      ...searchOffer,
      state: 'results',
      total: 2,
    });
  }),
);

it.effect('answers every Product without a price when Pricing proved none, and never states prices unavailable', () =>
  Effect.gen(function* allWithoutPrice() {
    const absent = [bareOccurrence, packOccurrence];
    const { result } = yield* customerListing('empty_first')(renewedPage, { absent });
    expect(Result.getOrThrow(result)).toStrictEqual({
      items: [
        { ...sawItem, prices: [] },
        { ...drillItem, prices: [] },
      ],
      sort: 'RELEVANCE',
      ...searchOffer,
      state: 'results',
      total: 2,
    });
    // Every relevant selection was answered, so a price order is backed: the Product has no price and comes last.
    const ordered = yield* listingFixture(askForPriceOrder, 'price_desc_drill')(renewedPage, { absent });
    expect(Result.getOrThrow(ordered.result)).toStrictEqual({
      items: [{ ...drillItem, prices: [] }],
      sort: 'PRICE_DESC',
      ...searchOffer,
      state: 'results',
      total: 1,
    });
    // The Saw has no relevant selection, so it has no price either: the same rule as beside priced Products, so both
    // come in identity order.
    const unnamed = yield* listingFixture(askForPriceOrder, 'price_desc')(renewedPage, { absent });
    expect(Result.getOrThrow(unnamed.result)).toStrictEqual({
      items: [
        { ...drillItem, prices: [] },
        { ...sawItem, prices: [] },
      ].toSorted((left, right) => Order.String(left.productId, right.productId)),
      sort: 'PRICE_DESC',
      ...searchOffer,
      state: 'results',
      total: 2,
    });
  }),
);

it.effect('keeps a Product whose relevant choice has no price in a price order with its other released price', () =>
  Effect.gen(function* unpricedLast() {
    const { result } = yield* listingFixture(askForPriceOrder, 'price_desc_drill')(renewedPage, {
      absent: [packOccurrence],
    });
    // Its package has no price for this customer, so it is ranked by its bare Variant's price, never as zero.
    expect(Result.getOrThrow(result)).toStrictEqual({
      items: [{ ...drillItem, prices: [{ ...displayed, amount: '12.50' }] }],
      sort: 'PRICE_DESC',
      ...searchOffer,
      state: 'results',
      total: 1,
    });
  }),
);

it.effect('answers an exact choice Pricing proved has no price with none, and its priced sibling with its own', () =>
  Effect.gen(function* exactWithoutPrice() {
    for (const [target, expected] of [
      [exactPackage, []],
      [exactVariant, [{ ...displayed, amount: '12.50' }]],
    ] as const) {
      const { result } = yield* customerListing(target)(renewedPage, { absent: [packOccurrence] });
      const answer = Result.getOrThrow(result);
      expect(answer).not.toHaveProperty('pricing');
      expect(answer.state === 'results' ? answer.items[0]?.prices : undefined).toStrictEqual(expected);
    }
  }),
);

/** The priced listing with these price questions; Search answers in the order it was asked. */
const askWith =
  (question: Pick<StorefrontProductSearchRequest, 'filters' | 'sort'>) => (channel: StorefrontCustomerChannelContext) =>
    answerSearchList(
      { payload: { ...listingPayload, ...question, retail: { ...retail, pricing: 'one_unit' } } },
      channel,
    );
const fromZero = { filters: { price: { min: '0' } } } as const;

it.effect('shows exactly the prices it is ordered and ranged by: those of its relevant selections', () =>
  Effect.gen(function* matchingSelections() {
    // The Drill's only relevant selection, its bare Variant, has no price; its package costs 25.75 but is not relevant.
    const absent = [bareOccurrence];
    const ordered = yield* listingFixture(askWith({ sort: 'PRICE_DESC' }), 'matching_bare')(renewedPage, { absent });
    expect(Result.getOrThrow(ordered.result)).toStrictEqual({
      items: [{ ...drillItem, prices: [] }],
      sort: 'PRICE_DESC',
      ...searchOffer,
      state: 'results',
      total: 1,
    });
    const ranged = yield* listingFixture(askWith(fromZero), 'matching_bare')(renewedPage, { absent });
    expect(Result.getOrThrow(ranged.result)).toMatchObject({ items: [], total: 0 });
    // Without a price question it shows the same: what it shows never depends on the order asked.
    const plain = yield* listingFixture(askWith({}), 'matching_bare')(renewedPage, { absent });
    expect(Result.getOrThrow(plain.result)).toMatchObject({ items: [{ ...drillItem, prices: [] }] });
  }),
);

it.effect('orders and ranges an exact choice by its own price, never by a sibling of the broad cohort', () =>
  Effect.gen(function* exactBroad() {
    // Broad compatibility: the cohort holds both choices, the exact bare Variant has no price, its package 25.75.
    const absent = [bareOccurrence];
    const read = (question: Pick<StorefrontProductSearchRequest, 'filters' | 'sort'>) =>
      listingFixture(askWith(question), exactVariant)(renewedPage, { absent });
    const shown = yield* read({});
    expect(Result.getOrThrow(shown.result)).toMatchObject({ items: [{ prices: [] }] });
    const ranged = yield* read({ filters: { price: { max: '30', min: '20' } } });
    expect(Result.getOrThrow(ranged.result)).toMatchObject({ items: [], total: 0 });
  }),
);

it.effect('keeps a real Pricing failure beside a proven absence as prices unavailable, never as a partial answer', () =>
  Effect.gen(function* failureBesideAbsence() {
    // The absence is stated for an occurrence that was never asked, so the answer does not pair with the purchases.
    const unpaired = yield* verifyCustomerListing(renewedPage, {
      absent: [id(999)],
      rejectedPrices: listingPrices.slice(1),
    });
    expect(Result.getOrThrow(unpaired.result)).toStrictEqual(pricesUnavailable);
    // One purchase answered both with a price and as absent is no answer at all.
    const twice = yield* verifyCustomerListing(renewedPage, {
      absent: [bareOccurrence],
      rejectedPrices: listingPrices,
    });
    expect(Result.getOrThrow(twice.result)).toStrictEqual(pricesUnavailable);
    // A price order needs the prices: a real failure beside an absence still refuses it.
    const ordered = yield* listingFixture(askForPriceOrder, 'price_desc_drill')(renewedPage, {
      absent: [packOccurrence],
      rejectedPrices: [],
    });
    expect(Option.getOrThrow(Result.getFailure(ordered.result))).toMatchObject({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }),
);

it.effect('refuses a missing exact Variant or package instead of pricing an adjacent selection', () =>
  Effect.gen(function* missingTarget() {
    const otherVariant = { ...variantRef, resourceId: id(40) };
    for (const target of [
      { ...exactVariant, variantRef: otherVariant },
      { ...exactPackage, variantRef: otherVariant },
      { ...exactPackage, packageDefinitionRef: { ...optionRef, resourceId: id(40) } },
    ]) {
      const { result } = yield* customerListing(target)();
      expect(Option.getOrThrow(Result.getFailure(result))).toMatchObject(unavailableListing);
    }
  }),
);

it.effect('refuses a replayed proof before renewed Search and identifies the failing owner operation', () =>
  Effect.gen(function* replayedProof() {
    const { result, trail } = yield* verifyCustomerListing('replay');
    expect(Option.getOrThrow(Result.getFailure(result))).toMatchObject(unavailableListing);
    expect(ownerFactsOf(trail, { outcomeCode: 'CUSTOMER_DATA_UNAVAILABLE', routeKey: 'search.list' })).toStrictEqual({
      failedOwner: 'commerce-customer-context',
      ownerCapability: 'commerce.customer-context.api.issue-storefront-discovery-proof',
      ownersCalled: ['commerce-customer-context', 'commerce-search', 'pricing'],
    });
  }),
);

it.effect('withholds prices when renewed Search reaches the shorter route deadline', () =>
  Effect.gen(function* routeDeadline() {
    const { result } = yield* verifyCustomerListing(renewedPage, { receiptAt: 5000 });
    expect(Option.getOrThrow(Result.getFailure(result))).toMatchObject(unavailableListing);
  }),
);

it.effect('checks the route cutoff again after both observations succeed, immediately before release', () =>
  Effect.gen(function* releaseDeadline() {
    const clock = yield* Clock.Clock;
    for (const releaseAt of [4999, 5000, 999]) {
      const observations: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          if (span.name === 'StorefrontSearch.verifiedRetailListing') {
            observations.push(span);
          }
          return span;
        },
      });
      // Move only the release clock. No dependence on the number of clock samples inside an owner call.
      const succeeded = () => observations.some(({ status }) => 'exit' in status && Exit.isSuccess(status.exit));
      const time = () => (succeeded() ? now + releaseAt : clock.currentTimeMillisUnsafe());
      const read = listingFixture((channel) =>
        askForPrices(channel).pipe(
          Effect.withTracer(tracer),
          Effect.provideService(Clock.Clock, {
            currentTimeMillis: Effect.sync(time),
            currentTimeMillisUnsafe: time,
            currentTimeNanos: clock.currentTimeNanos,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            sleep: (duration) => clock.sleep(duration),
          }),
        ),
      );
      const { result } = yield* read();
      expect(succeeded()).toBe(true);
      if (releaseAt === 4999) {
        expect(Result.isSuccess(result)).toBe(true);
      } else {
        expect(Option.getOrThrow(Result.getFailure(result))).toMatchObject(unavailableListing);
      }
    }
  }),
);

it.effect(
  'refuses denied renewal or a removed package and answers a substituted price as unavailable, never as Guest',
  () =>
    Effect.gen(function* customerRefusals() {
      const denied = yield* verifyCustomerListing('denied');
      expect(Option.getOrThrow(Result.getFailure(denied.result))).toMatchObject({ code: 'PROFILE_ACCESS_DENIED' });
      const { retailPricing } = renewedPage;
      const { catalog } = retailPricing;
      const products = [{ ...group, selections: [bare.choice] }];
      const changed = yield* verifyCustomerListing({
        ...renewedPage,
        retailPricing: {
          ...retailPricing,
          catalog: {
            ...catalog,
            pricing: { ...catalog.pricing, handoffs: catalog.pricing.handoffs.slice(0, 1), products },
            selections: { ...catalog.selections, products },
          },
          priceCohorts: [{ productRef, selections: [bare.choice.selection] }],
        },
      });
      expect(Option.getOrThrow(Result.getFailure(changed.result))).toMatchObject(unavailableListing);
      const substituted = listingPrices.map((price, index) =>
        index === 1 ? { ...price, occurrenceId: id(999) } : price,
      );
      const mismatch = yield* verifyCustomerListing(renewedPage, { rejectedPrices: substituted });
      expect(Result.getOrThrow(mismatch.result)).toStrictEqual(pricesUnavailable);
    }),
);

it.effect('stops before renewed discovery and releases no price for malformed or unknown Pricing occurrences', () =>
  Effect.gen(function* invalidOccurrences() {
    for (const occurrenceId of ['', id(999)]) {
      const response = listingPrices
        .toReversed()
        .map((price, index) => (index === 0 ? { ...price, occurrenceId } : price));
      const { result } = yield* verifyListing(renewedPage, { rejectedPrices: response });
      const unpriced = Result.getOrThrow(result);
      expect(unpriced).toMatchObject({ kind: 'unpriced', pairs: [] });
      expect(unpriced.listing.products).toStrictEqual(listing.products);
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
      Option.getOrThrow(Result.getFailure((yield* verifyListing(duplicate, { proofAt: 0 })).result)),
    ).toMatchObject(unavailableListing);
    expect(Option.getOrThrow(Result.getFailure((yield* verifyListing(replay, { proofAt: 0 })).result))).toMatchObject(
      unavailableListing,
    );
    expect(Result.isSuccess((yield* verifyListing(fresh, { proofAt: 0 })).result)).toBe(true);
  }),
);

it.effect('accepts a Catalog assessment at renewed Search receipt but not later', () =>
  Effect.gen(function* futureAssessment() {
    const future = observedPage(1000, 15_000, 1002);
    expect(Option.getOrThrow(Result.getFailure((yield* verifyListing(future)).result))).toMatchObject(
      unavailableListing,
    );
    expect(Result.isSuccess((yield* verifyListing(future, { receiptAt: 1002 })).result)).toBe(true);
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
    expect(
      Option.getOrThrow(Result.getFailure((yield* verifyListing(renewedPage, { expire: true })).result)),
    ).toMatchObject(unavailableListing);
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
        priceCohorts: [...retailPricing.priceCohorts, { productRef: second, selections: [] }],
      },
    };
    for (const mismatch of [
      { page: initialPage, request: { sort: 'TITLE_ASC' } },
      { page: initialPage, request: { facets: true } },
      { page: oversized, request: { limit: 1 } },
    ] as const) {
      expect(
        Option.getOrThrow(Result.getFailure((yield* verifyListing(renewedPage, { mismatch })).result)),
      ).toMatchObject(unavailableListing);
    }
  }),
);
