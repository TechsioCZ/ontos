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
import { Array as Arr, DateTime, Effect, HashMap, Option, Redacted, Schema } from 'effect';

import { callCustomerOwner, callStorefrontOwner } from './channel-gateway.ts';
import { retailContextCall, storefrontContextCall } from './purchasing-context.ts';

const withinWindow = (previous: DateTime.Utc, sample: DateTime.Utc, expires: DateTime.Utc) =>
  DateTime.isLessThanOrEqualTo(previous, sample) && DateTime.isLessThan(sample, expires);

/**
 * The customer's own context, from the storefront's Market and currency reference of the same request. The profile is
 * checked by Customer Context alone. A context that cannot be issued is a declared refusal: this read has no price to
 * state without it.
 */
const customerPriceContext = Effect.fn('RetailPricingAlternatives.context')(function* customerContext(
  channel: StorefrontCustomerChannelContext,
  marketId: string,
  profileId: string,
  listing: { admittedAt: DateTime.Utc; cutoff: DateTime.Utc },
) {
  const workload = yield* channel.delegate('commerce-customer-context');
  const marketDispatch = yield* DateTime.now;
  if (!withinWindow(listing.admittedAt, marketDispatch, listing.cutoff)) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const market = yield* callStorefrontOwner(channel, storefrontContextCall(channel, marketId, workload));
  const now = yield* DateTime.now;
  if (
    market.outcome !== 'ISSUED' ||
    market.channelId !== channel.channel ||
    market.marketId !== marketId ||
    market.sellingLegalEntityId !== channel.sellingLegalEntityId
  ) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const marketStart = DateTime.make(market.operationTime);
  const marketExpiry = DateTime.make(market.validUntil);
  if (Option.isNone(marketStart) || Option.isNone(marketExpiry)) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const cutoff = DateTime.min(listing.cutoff, marketExpiry.value);
  if (DateTime.isLessThan(marketStart.value, marketDispatch) || !withinWindow(marketStart.value, now, cutoff)) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const delegation = yield* channel.customer.delegate('commerce-customer-context');
  const delegatedAt = yield* DateTime.now;
  if (!withinWindow(now, delegatedAt, cutoff)) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const view = yield* callCustomerOwner(
    channel,
    retailContextCall(channel, market.marketContextRef, profileId, delegation),
  );
  const observedAt = yield* DateTime.now;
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
    !Option.exists(DateTime.make(view.operationTime), DateTime.between({ maximum: observedAt, minimum: delegatedAt }))
  ) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const expires = DateTime.min(cutoff, customerExpiry.value);
  if (!withinWindow(delegatedAt, observedAt, expires)) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  return { customerExpiry: customerExpiry.value, expires, observedAt, view };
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
    purchases: handoffs.map((handoff, index) => ({
      decision: {
        commercialScope: { channelId: view.channelId, marketId, sellingLegalEntityId: view.sellingLegalEntityId },
        currencyCode,
        lines: [
          {
            catalog: handoff,
            occurrenceId: `selection-${index}`,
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

/** The wire schema guarantees distinct occurrence IDs; their order is not authoritative. */
const releasedPricesMatch = (
  request: CurrentPricingAlternativesRequest,
  answer: Extract<CurrentPricingAlternativesResponse, { kind: 'verified' }>,
  { customerExpiry, view }: RetailContext,
  at: DateTime.Utc,
  now: DateTime.Utc,
) => {
  const leases = HashMap.fromIterable(
    request.purchases.flatMap(({ decision }) =>
      decision.lines.map(({ catalog, occurrenceId }) => [occurrenceId, catalog.evidence.validUntil] as const),
    ),
  );
  return (
    answer.prices.length === HashMap.size(leases) &&
    answer.prices.every(({ currencyCode, nextApplicabilityBoundary, observedAt, occurrenceId }) => {
      const lease = HashMap.get(leases, occurrenceId).pipe(
        Option.flatMap(Option.fromUndefinedOr),
        Option.flatMap((end) => DateTime.make(end)),
      );
      return (
        currencyCode === view.currencyCode &&
        Option.exists(DateTime.make(observedAt), DateTime.between({ maximum: now, minimum: at })) &&
        nextApplicabilityBoundary !== undefined &&
        Option.isSome(lease) &&
        Option.exists(
          DateTime.make(nextApplicabilityBoundary),
          (end) =>
            DateTime.isGreaterThan(end, now) &&
            DateTime.isLessThanOrEqualTo(end, DateTime.min(customerExpiry, lease.value)),
        )
      );
    })
  );
};

/** Three single-use grants from the listing budget: storefront Market, customer context, customer Pricing. */
export const readRetailPricingAlternatives = Effect.fn('RetailPricingAlternatives.read')(function* read(
  channel: StorefrontCustomerChannelContext,
  listing: Listing,
  retail: StorefrontProductSearchRetail,
  languageTag: string,
  finishBy: number,
) {
  const unavailable = () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  const deadline = DateTime.make(finishBy);
  const start = yield* DateTime.now;
  if (
    Option.isNone(deadline) ||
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
  if (
    discovery.tenantId !== channel.tenantId ||
    discovery.channel !== channel.channel ||
    discovery.storefrontAppId !== channel.storefrontAppId ||
    discovery.sellingLegalEntityId !== channel.sellingLegalEntityId ||
    discovery.marketId !== retail.marketId ||
    discovery.retailProfileId !== retail.retailProfileId ||
    discovery.languageTag !== languageTag ||
    DateTime.isGreaterThan(discovery.evaluatedAt, start) ||
    catalog.pricing.handoffs.length === 0 ||
    !catalogRetailSearchPricingCurrent(catalog, start)
  ) {
    return yield* unavailable();
  }
  const admittedAt = yield* DateTime.now;
  if (!withinWindow(start, admittedAt, cutoff)) {
    return yield* unavailable();
  }
  return yield* Effect.gen(function* ask() {
    const context = yield* customerPriceContext(channel, retail.marketId, retail.retailProfileId, {
      admittedAt,
      cutoff,
    });
    const nowAtRequest = yield* DateTime.now;
    if (!withinWindow(context.observedAt, nowAtRequest, context.expires)) {
      return yield* unavailable();
    }
    const request = yield* retailAlternativesRequest(channel, retailPricing, context, nowAtRequest);
    const preparedAt = yield* DateTime.now;
    if (!withinWindow(nowAtRequest, preparedAt, context.expires)) {
      return yield* unavailable();
    }
    const delegation = yield* channel.customer.delegate('pricing');
    const dispatchedAt = yield* DateTime.now;
    if (!withinWindow(preparedAt, dispatchedAt, context.expires)) {
      return yield* unavailable();
    }
    const answer = yield* callCustomerOwner(
      channel,
      executeCurrentPricingAlternativesWithAuthorization(
        request,
        Redacted.value(delegation.authorization),
        channel.correlationId,
        { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
      ),
    );
    const now = yield* DateTime.now;
    if (
      !withinWindow(dispatchedAt, now, context.expires) ||
      answer.kind !== 'verified' ||
      !releasedPricesMatch(request, answer, context, dispatchedAt, now)
    ) {
      return yield* unavailable();
    }
    const expires = Arr.reduce(answer.prices, context.expires, (end, price) =>
      price.nextApplicabilityBoundary === undefined
        ? now
        : DateTime.min(end, DateTime.makeUnsafe(price.nextApplicabilityBoundary)),
    );
    if (!withinWindow(now, yield* DateTime.now, expires)) {
      return yield* unavailable();
    }
    return { answer, dispatchedAt, listing, request, retailPricing, validUntil: expires };
  }).pipe(Effect.timeoutOrElse({ duration: DateTime.distance(admittedAt, cutoff), orElse: unavailable }));
});
