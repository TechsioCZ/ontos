/**
 * One display price of one exact purchase (ADR-0035): Catalog states the quantity of the selection, and Pricing
 * decides the price for the purchasing context Customer Context issued. The edge composes the request from owner
 * answers only; it holds no amount, currency or context of its own.
 */
import { executeQuantityPreparationViewWithAuthorization } from '@app/catalog-customer-product-contracts/quantity-preparation/client';
import type { IssuedPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import type { StorefrontNoticeCode } from '@app/commerce-storefront-api-contracts';
import type {
  StorefrontChannelRequestContext,
  StorefrontOwnerDelegation,
} from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import type { StorefrontNotice } from '@app/commerce-storefront-api-contracts/notices';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts/problems';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import type { CurrentPricingDecisionResponse } from '@app/pricing-contracts/current-pricing-decision';
import { executeCurrentPricingDecisionWithAuthorization } from '@app/pricing-contracts/current-pricing-decision/client';
import { PricingCatalogQuantityHandoffSchema } from '@app/pricing-contracts/pricing-decision';
import { BigDecimal, Clock, Duration, Effect, Option, Redacted, Schema } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';
import { mapPricingOutcome } from './owner-outcome-mapping.ts';

/** The one line of a display price; Pricing answers it back under this identity. */
const OCCURRENCE_ID = 'storefront-display';

export interface ExactPurchase {
  readonly productId: string;
  readonly quantity: string;
  readonly unitId: string;
  readonly variantId: string;
}

/** What Customer Context issued: the scope of the decision and the context Pricing verifies with that owner. */
export interface IssuedPriceContext {
  readonly channelId: 'B2B' | 'B2C';
  readonly currencyCode: string;
  readonly marketId: string;
  readonly operationTime: string;
  readonly purchasingContext: IssuedPurchasingContextView;
}

export interface PricedPurchase {
  readonly notices: readonly StorefrontNotice[];
  readonly price: StorefrontPrice;
}

const asked = ({ quantity, unitId, variantId }: ExactPurchase) => ({
  authority: 'DISPLAY_ONLY' as const,
  quantity,
  unitId,
  variantId,
});

const priceNotices = {
  PRICE_CONFIGURATION_ERROR: storefrontNotice('PRICE_CONFIGURATION_ERROR'),
  PRICE_CONTEXT_CONFLICT: storefrontNotice('PRICE_CONTEXT_CONFLICT'),
  PRICE_NOT_APPLICABLE: storefrontNotice('PRICE_NOT_APPLICABLE'),
  PRICE_STALE: storefrontNotice('PRICE_STALE'),
  PRICE_TEMPORARILY_UNAVAILABLE: storefrontNotice('PRICE_TEMPORARILY_UNAVAILABLE'),
} as const satisfies Partial<Record<StorefrontNoticeCode, StorefrontNotice>>;
type PriceNoticeCode = keyof typeof priceNotices;
const isPriceNoticeCode = Schema.is(
  Schema.Literals([
    'PRICE_CONFIGURATION_ERROR',
    'PRICE_CONTEXT_CONFLICT',
    'PRICE_NOT_APPLICABLE',
    'PRICE_STALE',
    'PRICE_TEMPORARILY_UNAVAILABLE',
  ]),
);

const withoutAmount = (
  purchase: ExactPurchase,
  noticeCode: PriceNoticeCode,
  outcome: 'INDETERMINATE' | 'NO_PRICE' = 'INDETERMINATE',
): PricedPurchase => ({
  notices: [priceNotices[noticeCode]],
  price: { ...asked(purchase), outcome },
});

/** No Current decision: the price is not verified now, which says nothing about whether one exists. */
export const unansweredPrice = (purchase: ExactPurchase): PricedPurchase =>
  withoutAmount(purchase, 'PRICE_TEMPORARILY_UNAVAILABLE');

const ownerOptions = (delegation: StorefrontOwnerDelegation) => ({
  baseUrl: delegation.apiBaseUrl,
  compositionRevision: delegation.compositionRevision,
});

const catalogRef = (resourceType: string, resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});

const sameAmount = (left: string, right: string): boolean => {
  const leftValue = BigDecimal.fromString(left);
  const rightValue = BigDecimal.fromString(right);
  return Option.isSome(leftValue) && Option.isSome(rightValue) && BigDecimal.equals(leftValue.value, rightValue.value);
};

/**
 * Catalog's handoff for the asked selection, as the storefront workload: Catalog facts hold nothing about a customer.
 * `none`: Catalog cannot state the exact asked quantity in the asked Unit, so there is nothing to price.
 */
const prepareQuantity = Effect.fn('StorefrontPrice.prepareQuantity')(function* prepare(
  channel: StorefrontChannelRequestContext,
  purchase: ExactPurchase,
) {
  const { tenantId } = channel;
  const delegation = yield* channel.delegate('catalog');
  const prepared = yield* executeQuantityPreparationViewWithAuthorization(
    {
      amount: purchase.quantity,
      purpose: 'PRICING',
      selection: {
        productRef: {
          ...catalogRef('commerce.catalog.product', purchase.productId, tenantId),
          resourceType: 'commerce.catalog.product',
        },
        variantRef: {
          ...catalogRef('commerce.catalog.variant', purchase.variantId, tenantId),
          resourceType: 'commerce.catalog.variant',
        },
      },
    },
    delegation.authorization,
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(Effect.provideContext(channelOutboundTransport));
  if (prepared.status !== 'READY') {
    return Option.none();
  }
  const handoff = yield* Schema.decodeUnknownEffect(PricingCatalogQuantityHandoffSchema)(prepared);
  // A rounded, converted or differently counted quantity would price another purchase than the asked one.
  return handoff.unitRef.resourceId === purchase.unitId && sameAmount(handoff.quantity.resulting, purchase.quantity)
    ? Option.some(handoff)
    : Option.none();
});

const projectDecision = (
  purchase: ExactPurchase,
  evaluatedAt: string,
  decision: CurrentPricingDecisionResponse,
): PricedPurchase => {
  const component = mapPricingOutcome(decision.outcome);
  if (component.status === 'UNRESOLVED') {
    return isPriceNoticeCode(component.noticeCode)
      ? withoutAmount(
          purchase,
          component.noticeCode,
          decision.outcome === 'NO_APPLICABLE_PRICE' ? 'NO_PRICE' : 'INDETERMINATE',
        )
      : unansweredPrice(purchase);
  }
  const line = decision.outcome === 'PRICE_RESOLVED' ? decision.result.lines[0] : undefined;
  if (
    decision.outcome !== 'PRICE_RESOLVED' ||
    decision.result.lines.length !== 1 ||
    line === undefined ||
    line.occurrenceId !== OCCURRENCE_ID
  ) {
    return unansweredPrice(purchase);
  }
  const { amount, currencyCode } = line.publishedPreTaxAmount;
  return {
    notices: [],
    price: { ...asked(purchase), amount, currencyCode, evaluatedAt, outcome: 'PRICED', taxBasis: 'PRE_TAX' },
  };
};

const askPrice = Effect.fn('StorefrontPrice.ask')(function* ask<PricingError>(
  channel: StorefrontChannelRequestContext,
  purchase: ExactPurchase,
  context: IssuedPriceContext,
  pricing: Effect.Effect<StorefrontOwnerDelegation, PricingError>,
) {
  const handoff = yield* prepareQuantity(channel, purchase);
  if (Option.isNone(handoff)) {
    return withoutAmount(purchase, 'PRICE_CONTEXT_CONFLICT');
  }
  const request = yield* Schema.decodeUnknownEffect(CurrentPricingDecisionRequestSchema)({
    decision: {
      commercialScope: {
        channelId: context.channelId,
        marketId: context.marketId,
        sellingLegalEntityId: channel.sellingLegalEntityId,
      },
      currencyCode: context.currencyCode,
      lines: [
        {
          catalog: handoff.value,
          occurrenceId: OCCURRENCE_ID,
          pricingBasis: { quantity: '1', unitRef: handoff.value.unitRef },
        },
      ],
      monetaryBoundary: 'PRE_TAX',
      operationTime: context.operationTime,
      purchasingContext: context.purchasingContext,
      tenantId: channel.tenantId,
    },
    subject: context.purchasingContext.subject,
  });
  const delegation = yield* pricing;
  const decision = yield* executeCurrentPricingDecisionWithAuthorization(
    request,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(Effect.provideContext(channelOutboundTransport));
  return projectDecision(purchase, context.operationTime, decision);
});

/**
 * The price beside an answer that stands without it: a refusal, a failure or an answer later than `finishBy` leaves it
 * unverified. `pricing` is the credential Pricing is asked with: the storefront's, or the signed-in customer's own.
 */
export const readPrice = Effect.fn('StorefrontPrice.read')(function* read<
  ContextError extends { readonly _tag: string },
>(
  channel: StorefrontChannelRequestContext,
  purchase: ExactPurchase,
  context: Effect.Effect<Option.Option<IssuedPriceContext>, ContextError>,
  pricing: Effect.Effect<StorefrontOwnerDelegation, StorefrontProblem>,
  finishBy: number,
) {
  const remaining = Math.max(0, finishBy - (yield* Clock.currentTimeMillis));
  return yield* context.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(unansweredPrice(purchase)),
        onSome: (issued) => askPrice(channel, purchase, issued, pricing),
      }),
    ),
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The price was not answered', { failure: _tag })),
    Effect.orElseSucceed(() => unansweredPrice(purchase)),
  );
});
