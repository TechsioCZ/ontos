import { catalogRetailSearchPricingCurrent } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { StorefrontProductSearchResponseSchema } from '@app/commerce-search-contracts/storefront-product-search';
import type { RetailListingPricing } from '@app/commerce-search-contracts/storefront-product-search';
import type { StorefrontProductSearchRetail } from '@app/commerce-storefront-api-contracts/search';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { STOREFRONT_DISPLAY_PRICE_REQUEST } from '@app/commerce-storefront-api-contracts/price';
import type {
  CurrentPricingAlternativesRequest,
  CurrentPricingAlternativesResponse,
} from '@app/pricing-contracts/current-pricing-alternatives';
import { CurrentPricingAlternativesRequestSchema } from '@app/pricing-contracts/current-pricing-alternatives';
import { executeCurrentPricingAlternativesWithAuthorization } from '@app/pricing-contracts/current-pricing-alternatives/client';
import { RequestDeadline } from '@app/core-runtime/execution/request-deadline';
import { Clock, Duration, DateTime, Effect, HashMap, Option, Redacted, Result, Schema, Struct } from 'effect';

import {
  callCustomerOwner,
  callStorefrontOwner,
  channelOutboundTransport,
  refuseOwnerFailure,
} from './channel-gateway.ts';
import { discoveryTransport, listingRoute } from './discovery-transport.ts';
import type { RetailReadWindow } from './discovery-transport.ts';
import { StorefrontPartialReasonSchema } from './channel-telemetry.ts';
import type { StorefrontPartialReason } from './channel-telemetry.ts';
import { mapOwnerReadFailure } from './owner-outcome-mapping.ts';
import { retailContextCall, storefrontContextCall } from './purchasing-context.ts';

export const retailHop = Effect.fnUntraced(function* retailHop<A, E, R>(
  channel: StorefrontCustomerChannelContext,
  window: RetailReadWindow,
  call: Effect.Effect<A, E, R>,
) {
  const unavailable = () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  const now = yield* Clock.currentTimeMillis;
  if (!window.accepts(now)) {
    return yield* unavailable();
  }
  window.dispatchedAt = Number.POSITIVE_INFINITY;
  window.receivedAt = Number.NEGATIVE_INFINITY;
  const result = yield* call.pipe(
    Effect.updateService(RequestDeadline, () => Option.some(window.until)),
    Effect.timeoutOrElse({ duration: Duration.millis(window.until - now), orElse: unavailable }),
    Effect.result,
  );
  if (!window.accepts(yield* Clock.currentTimeMillis)) {
    return yield* unavailable();
  }
  return yield* Effect.fromResult(result);
});

/**
 * Pricing alone released no price of this listing: its grant was not issued, it refused or failed, it answered
 * `incomplete` or `unavailable`, it did not answer within its share of the deadline, or its answer does not pair with
 * what was asked within their windows. A refusal and an outage are the same here, to the byte: no delay or other trace of
 * Pricing's answer is kept for the response. Every gate that decides which Products the customer sees already held
 * before Pricing was asked. A purchase Pricing proved has no applicable price is an answer, not this failure. `reason`
 * is for the operator's record only.
 */
export class RetailPricesUnavailable extends Schema.TaggedError<RetailPricesUnavailable>()('RetailPricesUnavailable', {
  reason: StorefrontPartialReasonSchema,
}) {}

const pricesUnavailable = (reason: StorefrontPartialReason) => Effect.fail(new RetailPricesUnavailable({ reason }));

/**
 * The customer's own context, from the storefront's Market and currency reference of the same request. The profile is
 * checked by Customer Context alone. A context that cannot be issued is a declared refusal: this read has no price to
 * state without it.
 */
const issueCustomerPriceContext = Effect.fn('RetailPricingAlternatives.context')(function* customerContext(
  channel: StorefrontCustomerChannelContext,
  { marketId, retailProfileId: profileId }: StorefrontProductSearchRetail,
  window: RetailReadWindow,
) {
  const workload = yield* retailHop(
    channel,
    window,
    Effect.suspend(() => channel.delegate('commerce-customer-context')),
  );
  const market = yield* retailHop(
    channel,
    window,
    callStorefrontOwner(channel, storefrontContextCall(channel, marketId, workload)),
  );
  // Only Pricing's currency-support outage can leave the page Search verified unpriced here; a failed Customer Context
  // call still refuses the request.
  if (market.outcome === 'PRICING_CURRENCY_SUPPORT_UNAVAILABLE') {
    return yield* pricesUnavailable('pricing_unavailable');
  }
  if (
    market.outcome !== 'ISSUED' ||
    market.channelId !== channel.channel ||
    market.marketId !== marketId ||
    market.sellingLegalEntityId !== channel.sellingLegalEntityId
  ) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const marketExpiry = DateTime.make(market.validUntil);
  if (
    Option.isNone(marketExpiry) ||
    !Option.exists(DateTime.make(market.operationTime), (time) => window.observed(time)) ||
    !window.shorten(marketExpiry.value)
  ) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const delegation = yield* retailHop(
    channel,
    window,
    Effect.suspend(() => channel.customer.delegate('commerce-customer-context')),
  );
  const view = yield* retailHop(
    channel,
    window,
    callCustomerOwner(channel, retailContextCall(channel, market.marketContextRef, profileId, delegation)),
  );
  if (view.outcome === 'PROFILE_NOT_AVAILABLE') {
    return yield* channel.refuse({ code: 'PROFILE_ACCESS_DENIED' });
  }
  if (view.outcome === 'PROFILE_RECONCILIATION_REQUIRED') {
    return yield* channel.refuse({ code: 'PROFILE_RECONCILIATION_REQUIRED' });
  }
  if (view.outcome !== 'ISSUED') {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const customerExpiry = DateTime.make(view.validUntil);
  if (
    Option.isNone(customerExpiry) ||
    DateTime.isGreaterThan(customerExpiry.value, marketExpiry.value) ||
    !Option.exists(DateTime.make(view.operationTime), (time) => window.observed(time)) ||
    !window.shorten(customerExpiry.value)
  ) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  return { customerExpiry: customerExpiry.value, market, view };
});

/** The customer's price context over the listing's own transport. It names no Product, so it may run beside Search. */
export const customerPriceContext = (
  channel: StorefrontCustomerChannelContext,
  retail: StorefrontProductSearchRetail,
  window: RetailReadWindow,
) =>
  discoveryTransport(listingRoute, undefined, window).pipe(
    Effect.flatMap((transport) =>
      issueCustomerPriceContext(channel, retail, window).pipe(Effect.provideContext(transport)),
    ),
  );

type Listing = typeof StorefrontProductSearchResponseSchema.Type;
const isListing = Schema.is(StorefrontProductSearchResponseSchema);
type RetailContext = Effect.Success<ReturnType<typeof customerPriceContext>>;

const retailAlternativesRequest = Effect.fnUntraced(function* request(
  channel: Pick<StorefrontCustomerChannelContext, 'tenantId' | 'sellingLegalEntityId' | 'refuse'>,
  {
    catalog: {
      pricing: { handoffs },
    },
    context: discovery,
  }: RetailListingPricing,
  { view }: RetailContext,
  now: DateTime.Utc,
) {
  const { marketId, retailProfileId: profileId } = discovery;
  const { currencyCode, purchasingContext } = view;
  const { actor, subject } = purchasingContext;
  const operationTime = DateTime.formatIso(now);

  if (
    actor.kind !== 'PRINCIPAL' ||
    actor.principalId !== discovery.principalId ||
    subject.kind !== 'PROFILE' ||
    subject.profileRef.tenantId !== channel.tenantId ||
    subject.authorizationSubject.kind !== 'RETAIL' ||
    subject.profileRef.resourceType !== 'commerce.customer-context.retail-customer-profile' ||
    subject.profileRef.resourceId !== profileId ||
    purchasingContext.currencyResolution.currencyCode !== currencyCode ||
    view.channelId !== 'B2C' ||
    view.marketId !== marketId ||
    view.sellingLegalEntityId !== channel.sellingLegalEntityId
  ) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  return yield* Schema.decodeUnknownEffect(CurrentPricingAlternativesRequestSchema)({
    purchases: handoffs.map((handoff) => ({
      decision: {
        commercialScope: { channelId: view.channelId, marketId, sellingLegalEntityId: view.sellingLegalEntityId },
        currencyCode,
        lines: [
          {
            catalog: handoff,
            occurrenceId: handoff.evidence.membership.attestationId,
            pricingBasis: { quantity: STOREFRONT_DISPLAY_PRICE_REQUEST.pricingBasisQuantity, unitRef: handoff.unitRef },
          },
        ],
        monetaryBoundary: STOREFRONT_DISPLAY_PRICE_REQUEST.monetaryBoundary,
        operationTime,
        purchasingContext,
        tenantId: channel.tenantId,
      },
      subject,
    })),
  }).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' })));
});

/**
 * Each purchase with its released price, or among those Pricing proved have no applicable price for this customer, or
 * why they do not pair. Every purchase is answered exactly once; the wire schema guarantees distinct occurrence IDs, and
 * their order is not authoritative. A price and an absence alike hold from their proof, which this request observed,
 * until their own boundary, which lies within the customer's context and the Catalog handoff lease.
 */
const pairReleasedPrices = (
  request: CurrentPricingAlternativesRequest,
  answer: Extract<CurrentPricingAlternativesResponse, { kind: 'verified' }>,
  { customerExpiry, view }: RetailContext,
  window: RetailReadWindow,
) => {
  const mismatch = { kind: 'unpaired', reason: 'pricing_mismatch' } as const;
  const stale = { kind: 'unpaired', reason: 'pricing_unavailable' } as const;
  if (answer.prices.length + answer.noApplicablePrice.length !== request.purchases.length) {
    return mismatch;
  }
  const prices = HashMap.fromIterable(answer.prices.map((price) => [price.occurrenceId, price] as const));
  const absent = HashMap.fromIterable(
    answer.noApplicablePrice.map((absence) => [absence.occurrenceId, absence] as const),
  );
  const pairs = [];
  const withoutPrice = [];
  let expires = DateTime.makeUnsafe(window.until);
  for (const purchase of request.purchases) {
    const [line] = purchase.decision.lines;
    if (line === undefined || purchase.decision.lines.length !== 1 || line.catalog.evidence.validUntil === undefined) {
      return mismatch;
    }
    const price = HashMap.get(prices, line.occurrenceId);
    const absence = HashMap.get(absent, line.occurrenceId);
    const answered = Option.isSome(price) ? price : absence;
    if (Option.isNone(answered) || (Option.isSome(price) && price.value.currencyCode !== view.currencyCode)) {
      return mismatch;
    }
    const lease = DateTime.make(line.catalog.evidence.validUntil);
    const { nextApplicabilityBoundary, observedAt } = answered.value;
    const boundary = nextApplicabilityBoundary === undefined ? Option.none() : DateTime.make(nextApplicabilityBoundary);
    if (
      !Option.exists(DateTime.make(observedAt), (time) => window.observed(time)) ||
      Option.isNone(lease) ||
      Option.isNone(boundary) ||
      DateTime.toEpochMillis(boundary.value) <= window.checkedAt ||
      DateTime.isGreaterThan(boundary.value, DateTime.min(customerExpiry, lease.value))
    ) {
      return stale;
    }
    expires = DateTime.min(expires, boundary.value);
    if (Option.isSome(price)) {
      pairs.push({ price: price.value, purchase });
    } else {
      withoutPrice.push(purchase);
    }
  }
  return { expires, kind: 'paired', pairs, withoutPrice } as const;
};

const matchesDiscovery = (
  discovery: RetailListingPricing['context'],
  channel: StorefrontCustomerChannelContext,
  retail: StorefrontProductSearchRetail,
  languageTag: string,
) =>
  discovery.tenantId === channel.tenantId &&
  discovery.channel === channel.channel &&
  discovery.storefrontAppId === channel.storefrontAppId &&
  discovery.sellingLegalEntityId === channel.sellingLegalEntityId &&
  discovery.marketId === retail.marketId &&
  discovery.retailProfileId === retail.retailProfileId &&
  discovery.languageTag === languageTag;

/**
 * The part of the listing deadline Pricing never gets: once Pricing has not answered by then, the verified page is still
 * answered without prices, as for an outage, instead of the whole request running out.
 */
export const PRICING_ANSWER_RESERVE_MILLIS = 250;

const PricingStepSchema = Schema.Literals(['delegation', 'execution']);
type PricingStep = typeof PricingStepSchema.Type;
const recordPricingFailure = (
  channel: StorefrontCustomerChannelContext,
  pricingBoundary:
    | `${PricingStep}_${'cutoff' | 'failed'}`
    | 'answer_withheld'
    | 'answer_expired'
    | 'answer_mismatch'
    | 'window_expired',
) =>
  Effect.logWarning('Commerce storefront pricing failure').pipe(
    Effect.annotateLogs({ ...Struct.pick(channel, ['correlationId']), pricingBoundary }),
  );

/**
 * One hop of the Pricing step, bounded by `until`, the Pricing share of the read window. Running out of that share is
 * Pricing's own outage; the window itself running out still refuses, as for every other hop.
 */
const pricingHop = Effect.fnUntraced(function* pricingHop<A, E, R>(
  channel: StorefrontCustomerChannelContext,
  window: RetailReadWindow,
  until: number,
  step: PricingStep,
  call: Effect.Effect<A, E, R>,
) {
  const now = yield* Clock.currentTimeMillis;
  if (!window.accepts(now)) {
    yield* recordPricingFailure(channel, 'window_expired');
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  if (now >= until) {
    yield* recordPricingFailure(channel, `${step}_cutoff`);
    return yield* pricesUnavailable('pricing_unavailable');
  }
  window.dispatchedAt = Number.POSITIVE_INFINITY;
  window.receivedAt = Number.NEGATIVE_INFINITY;
  // The transport captures its context, so construct it under the same deadline that interrupts the hop.
  const result = yield* discoveryTransport(listingRoute, undefined, window).pipe(
    Effect.flatMap((transport) => call.pipe(Effect.provideContext(transport))),
    Effect.updateService(RequestDeadline, () => Option.some(until)),
    Effect.timeoutOrElse({
      duration: Duration.millis(until - now),
      orElse: () => pricesUnavailable('pricing_unavailable'),
    }),
    Effect.result,
  );
  const finishedAt = yield* Clock.currentTimeMillis;
  if (!window.accepts(finishedAt)) {
    yield* recordPricingFailure(channel, 'window_expired');
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  if (Result.isFailure(result)) {
    yield* recordPricingFailure(channel, finishedAt >= until ? `${step}_cutoff` : `${step}_failed`);
  }
  return yield* Effect.fromResult(result);
});

const isStatusProblem = Schema.is(Schema.Struct({ status: Schema.Number }));
/**
 * Pricing's answers about the customer or the question rather than about itself: a profile it cannot read as it is, a
 * customer record it does not find, or a request it rejects as invalid, which is an edge defect. They refuse exactly as
 * any customer read does and are never hidden in a partial answer.
 */
const customerOrRequestStatuses: ReadonlySet<number> = new Set([400, 404, 409, 422]);

/** A failed Pricing call: its own refusal or outage degrades the answer; a customer or request problem refuses it. */
const pricingCallFailure =
  (channel: StorefrontCustomerChannelContext) =>
  (
    failure: Effect.Error<ReturnType<typeof executeCurrentPricingAlternativesWithAuthorization>>,
  ): Effect.Effect<never, RetailPricesUnavailable | StorefrontProblem> => {
    const status = isStatusProblem(failure) ? failure.status : undefined;
    if (status !== undefined && customerOrRequestStatuses.has(status)) {
      return refuseOwnerFailure(channel, mapOwnerReadFailure(failure));
    }
    return pricesUnavailable(status === 401 || status === 403 ? 'pricing_denied' : 'pricing_unavailable');
  };

/**
 * The Pricing grant and call. Shell failing to issue the Pricing grant to this edge is Pricing's step failing; Shell
 * refusing the customer's own session, binding or company, or the attempt budget running out, refuses as for any grant.
 */
const dispatchPricing = Effect.fnUntraced(function* dispatchPricing(
  channel: StorefrontCustomerChannelContext,
  window: RetailReadWindow,
  request: CurrentPricingAlternativesRequest,
) {
  const until = window.until - PRICING_ANSWER_RESERVE_MILLIS;
  const delegation = yield* pricingHop(
    channel,
    window,
    until,
    'delegation',
    Effect.suspend(() => channel.customer.delegate('pricing')).pipe(
      Effect.catchIf(
        ({ code }) => code === 'AUTHORIZATION_UNAVAILABLE',
        () => pricesUnavailable('pricing_grant_unavailable'),
      ),
    ),
  );
  const answer = yield* pricingHop(
    channel,
    window,
    until,
    'execution',
    executeCurrentPricingAlternativesWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
    ).pipe(Effect.provideContext(channelOutboundTransport), Effect.catch(pricingCallFailure(channel))),
  );
  if (answer.kind !== 'verified') {
    yield* recordPricingFailure(channel, 'answer_withheld');
    return yield* pricesUnavailable(answer.kind === 'incomplete' ? 'pricing_incomplete' : 'pricing_unavailable');
  }
  return answer;
});

const askPricing = Effect.fnUntraced(function* askPricing(
  channel: StorefrontCustomerChannelContext,
  retailPricing: RetailListingPricing,
  window: RetailReadWindow,
  customerContext: ReturnType<typeof customerPriceContext>,
) {
  const unavailable = () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  const context = yield* customerContext;
  const nowAtRequest = yield* DateTime.now;
  if (!window.accepts(DateTime.toEpochMillis(nowAtRequest))) {
    return yield* unavailable();
  }
  const request = yield* retailAlternativesRequest(channel, retailPricing, context, nowAtRequest);
  const answer = yield* dispatchPricing(channel, window, request);
  const released = pairReleasedPrices(request, answer, context, window);
  if (released.kind === 'unpaired') {
    yield* recordPricingFailure(channel, released.reason === 'pricing_mismatch' ? 'answer_mismatch' : 'answer_expired');
    return yield* pricesUnavailable(released.reason);
  }
  const { expires, pairs, withoutPrice } = released;
  const checkedAt = yield* DateTime.now;
  if (!window.shorten(expires) || !window.accepts(DateTime.toEpochMillis(checkedAt))) {
    yield* recordPricingFailure(channel, 'answer_expired');
    return yield* unavailable();
  }
  const dispatchedAt = DateTime.makeUnsafe(window.dispatchedAt);
  // The storefront's display purchasing context of the Market, issued for this request: a stocked listing asks
  // Availability in it rather than asking Customer Context again.
  const { market } = context;
  return { answer, checkedAt, dispatchedAt, market, pairs, request, retailPricing, validUntil: expires, withoutPrice };
});

/**
 * The customer's prices of one verified listing: one Pricing grant and call, in the customer's price context
 * (`customerPriceContext`), which is taken only once the listing is admitted.
 */
export const readRetailPricingAlternatives = Effect.fn('RetailPricingAlternatives.read')(function* read(
  channel: StorefrontCustomerChannelContext,
  listing: Listing,
  retail: StorefrontProductSearchRetail,
  languageTag: string,
  window: RetailReadWindow,
  customerContext: ReturnType<typeof customerPriceContext>,
) {
  const unavailable = () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  const inherited = yield* RequestDeadline;
  const deadline = DateTime.make(
    Math.min(
      window.until,
      Option.getOrElse(inherited, () => window.until),
    ),
  );
  const start = yield* DateTime.now;
  if (
    Option.isNone(deadline) ||
    !window.accepts(DateTime.toEpochMillis(start)) ||
    DateTime.isGreaterThanOrEqualTo(start, deadline.value) ||
    channel.channel !== 'B2C' ||
    channel.customer === undefined ||
    channel.guestSessionRef !== undefined
  ) {
    return yield* unavailable();
  }
  if (!isListing(listing) || listing.state !== 'results' || listing.retailPricing === undefined) {
    return yield* unavailable();
  }
  const { retailPricing } = listing;
  const { catalog, context: discovery, validUntil } = retailPricing;
  const cutoff = DateTime.min(deadline.value, validUntil);
  const { handoffs } = catalog.pricing;
  if (
    !matchesDiscovery(discovery, channel, retail, languageTag) ||
    DateTime.isGreaterThan(discovery.evaluatedAt, start) ||
    handoffs.length === 0 ||
    new Set(handoffs.map(({ evidence }) => evidence.membership.attestationId)).size !== handoffs.length ||
    !catalogRetailSearchPricingCurrent(catalog, start)
  ) {
    return yield* unavailable();
  }
  if (!window.shorten(cutoff)) {
    return yield* unavailable();
  }
  const priced = yield* askPricing(channel, retailPricing, window, customerContext).pipe(
    Effect.timeoutOrElse({ duration: DateTime.distance(start, cutoff), orElse: unavailable }),
  );
  return { ...priced, listing };
});
