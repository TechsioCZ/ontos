import { catalogRetailSearchPricingCurrent } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { StorefrontProductSearchResponseSchema } from '@app/commerce-search-contracts/storefront-product-search';
import type { RetailListingPricing } from '@app/commerce-search-contracts/storefront-product-search';
import type { StorefrontProductSearchRetail } from '@app/commerce-storefront-api-contracts/search';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { STOREFRONT_DISPLAY_PRICE_REQUEST } from '@app/commerce-storefront-api-contracts/price';
import type {
  CurrentPricingAlternativesRequest,
  CurrentPricingAlternativesResponse,
} from '@app/pricing-contracts/current-pricing-alternatives';
import { CurrentPricingAlternativesRequestSchema } from '@app/pricing-contracts/current-pricing-alternatives';
import { executeCurrentPricingAlternativesWithAuthorization } from '@app/pricing-contracts/current-pricing-alternatives/client';
import { RequestDeadline } from '@app/core-runtime/execution/request-deadline';
import { Clock, Duration, DateTime, Effect, HashMap, Option, Redacted, Schema } from 'effect';

import { callCustomerOwner, callStorefrontOwner } from './channel-gateway.ts';
import { discoveryTransport, listingRoute, RetailReadWindow } from './discovery-transport.ts';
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
 * The customer's own context, from the storefront's Market and currency reference of the same request. The profile is
 * checked by Customer Context alone. A context that cannot be issued is a declared refusal: this read has no price to
 * state without it.
 */
const customerPriceContext = Effect.fn('RetailPricingAlternatives.context')(function* customerContext(
  channel: StorefrontCustomerChannelContext,
  marketId: string,
  profileId: string,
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
  return { customerExpiry: customerExpiry.value, view };
});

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
 * Each purchase with its released price, or among those Pricing proved have no applicable price for this customer.
 * Every purchase is answered exactly once; the wire schema guarantees distinct occurrence IDs, and their order is not
 * authoritative.
 */
const pairReleasedPrices = (
  request: CurrentPricingAlternativesRequest,
  answer: Extract<CurrentPricingAlternativesResponse, { kind: 'verified' }>,
  { customerExpiry, view }: RetailContext,
  window: RetailReadWindow,
) => {
  if (answer.prices.length + answer.noApplicablePrice.length !== request.purchases.length) {
    return null;
  }
  const prices = HashMap.fromIterable(answer.prices.map((price) => [price.occurrenceId, price] as const));
  const absent = new Set(answer.noApplicablePrice);
  const pairs = [];
  const withoutPrice = [];
  let expires = DateTime.makeUnsafe(window.until);
  for (const purchase of request.purchases) {
    const [line] = purchase.decision.lines;
    if (line === undefined || purchase.decision.lines.length !== 1 || line.catalog.evidence.validUntil === undefined) {
      return null;
    }
    const lease = DateTime.make(line.catalog.evidence.validUntil);
    if (absent.has(line.occurrenceId)) {
      // The absence holds for the selection Catalog handed over, so it is answered no longer than that handoff; the
      // customer's own expiry already bounds the window.
      if (Option.isNone(lease) || DateTime.toEpochMillis(lease.value) <= window.checkedAt) {
        return null;
      }
      expires = DateTime.min(expires, lease.value);
      withoutPrice.push(purchase);
      continue;
    }
    const match = HashMap.get(prices, line.occurrenceId);
    if (Option.isNone(match) || match.value.nextApplicabilityBoundary === undefined) {
      return null;
    }
    const boundary = DateTime.make(match.value.nextApplicabilityBoundary);
    if (
      match.value.currencyCode !== view.currencyCode ||
      !Option.exists(DateTime.make(match.value.observedAt), (time) => window.observed(time)) ||
      Option.isNone(lease) ||
      Option.isNone(boundary) ||
      DateTime.toEpochMillis(boundary.value) <= window.checkedAt ||
      DateTime.isGreaterThan(boundary.value, DateTime.min(customerExpiry, lease.value))
    ) {
      return null;
    }
    expires = DateTime.min(expires, boundary.value);
    pairs.push({ price: match.value, purchase });
  }
  return { expires, pairs, withoutPrice };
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
 * Pricing alone released no price of this listing: its grant or call was refused or failed, it answered `incomplete` or
 * `unavailable`, or its answer does not pair with what was asked within their windows. A refusal and an outage are the
 * same here. Every gate that decides which Products the customer sees already held before Pricing was asked. A purchase
 * Pricing proved has no applicable price is an answer, not this failure.
 */
export class RetailPricesUnavailable extends Schema.TaggedError<RetailPricesUnavailable>()('RetailPricesUnavailable', {
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** The refusal or failure of the Pricing step, kept as the cause of its typed outcome. */
const pricesUnavailable = (cause: unknown) => Effect.fail(new RetailPricesUnavailable({ cause }));

const dispatchPricing = Effect.fnUntraced(function* dispatchPricing(
  channel: StorefrontCustomerChannelContext,
  window: RetailReadWindow,
  request: CurrentPricingAlternativesRequest,
) {
  const delegation = yield* retailHop(
    channel,
    window,
    Effect.suspend(() => channel.customer.delegate('pricing')),
  ).pipe(Effect.catch(pricesUnavailable));
  const answer = yield* retailHop(
    channel,
    window,
    callCustomerOwner(
      channel,
      executeCurrentPricingAlternativesWithAuthorization(
        request,
        Redacted.value(delegation.authorization),
        channel.correlationId,
        { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
      ),
    ),
  ).pipe(Effect.catch(pricesUnavailable));
  return answer.kind === 'verified' ? answer : yield* new RetailPricesUnavailable();
});

const askPricing = Effect.fnUntraced(function* askPricing(
  channel: StorefrontCustomerChannelContext,
  retailPricing: RetailListingPricing,
  retail: StorefrontProductSearchRetail,
  window: RetailReadWindow,
) {
  const unavailable = () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  const context = yield* customerPriceContext(channel, retail.marketId, retail.retailProfileId, window);
  const nowAtRequest = yield* DateTime.now;
  if (!window.accepts(DateTime.toEpochMillis(nowAtRequest))) {
    return yield* unavailable();
  }
  const request = yield* retailAlternativesRequest(channel, retailPricing, context, nowAtRequest);
  const answer = yield* dispatchPricing(channel, window, request);
  const released = pairReleasedPrices(request, answer, context, window);
  if (released === null) {
    return yield* new RetailPricesUnavailable();
  }
  const { expires, pairs, withoutPrice } = released;
  const checkedAt = yield* DateTime.now;
  if (!window.shorten(expires) || !window.accepts(DateTime.toEpochMillis(checkedAt))) {
    return yield* unavailable();
  }
  const dispatchedAt = DateTime.makeUnsafe(window.dispatchedAt);
  return { answer, checkedAt, dispatchedAt, pairs, request, retailPricing, validUntil: expires, withoutPrice };
});

/** Three single-use grants from the listing budget: storefront Market, customer context, customer Pricing. */
export const readRetailPricingAlternatives = Effect.fn('RetailPricingAlternatives.read')(function* read(
  channel: StorefrontCustomerChannelContext,
  listing: Listing,
  retail: StorefrontProductSearchRetail,
  languageTag: string,
  finishBy: number,
  window: RetailReadWindow = new RetailReadWindow(channel.startedAtMillis, finishBy),
) {
  const unavailable = () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  const inherited = yield* RequestDeadline;
  const deadline = DateTime.make(
    Math.min(
      finishBy,
      window.until,
      Option.getOrElse(inherited, () => finishBy),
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
  const priced = yield* askPricing(channel, retailPricing, retail, window).pipe(
    Effect.provideContext(yield* discoveryTransport(listingRoute, undefined, window)),
    Effect.timeoutOrElse({ duration: DateTime.distance(start, cutoff), orElse: unavailable }),
  );
  return { ...priced, listing };
});
