/**
 * One display price of one exact purchase (ADR-0036): Catalog states the quantity of the selection, and Pricing
 * decides the price for the purchasing context Customer Context issued. The edge composes the request from owner
 * answers only; it holds no amount, currency or context of its own.
 */
import type { QuantityPreparationViewResponseSchema } from '@app/catalog-customer-product-contracts/quantity-preparation';
import { executeQuantityPreparationViewWithAuthorization } from '@app/catalog-customer-product-contracts/quantity-preparation/client';
import type { IssuedPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import type {
  StorefrontChannelRequestContext,
  StorefrontOwnerDelegation,
} from '@app/commerce-storefront-api-contracts/channel-request';
import { STOREFRONT_DISPLAY_PRICE_REQUEST } from '@app/commerce-storefront-api-contracts/price';
import { STOREFRONT_OWNER_CAPABILITIES } from '@app/commerce-storefront-api-contracts/provenance';
import type { StorefrontPriceProvenance } from '@app/commerce-storefront-api-contracts/provenance';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import type { StorefrontNotice } from '@app/commerce-storefront-api-contracts/notices';
import { StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts/problems';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import type { CurrentPricingDecisionResponse } from '@app/pricing-contracts/current-pricing-decision';
import { executeCurrentPricingDecisionWithAuthorization } from '@app/pricing-contracts/current-pricing-decision/client';
import { PricingCatalogQuantityHandoffSchema } from '@app/pricing-contracts/pricing-decision';
import { Clock, Duration, Effect, Option, Redacted, Schema } from 'effect';

import { channelOutboundTransport, refuseOwnerFailure } from './channel-gateway.ts';
import { mapOwnerReadFailure, mapPricingOutcome } from './owner-outcome-mapping.ts';
import { ownerOptions, readTaxInclusivePrice, sameAmount } from './product-price-tax.ts';

/** The whole pack asked about, as Catalog lists it: its Package Definition and the content in force. */
export interface PurchasedPack {
  readonly packageDefinitionId: string;
  readonly revision: number;
  readonly revisionId: string;
}

export interface ExactPurchase {
  readonly packageOption?: PurchasedPack | undefined;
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
  readonly purchasingContext: IssuedPurchasingContextView;
}

/** What one price read needs of the request: the credentials of its owners and the declared refusal. */
export type PriceChannel = Pick<
  StorefrontChannelRequestContext,
  'correlationId' | 'delegate' | 'refuse' | 'sellingLegalEntityId' | 'tenantId'
>;

export interface PricedPurchase {
  readonly notices: readonly StorefrontNotice[];
  readonly price: StorefrontPrice;
  /** The owner capability whose answer the price is; absent when no owner answered, so the price is unverified. */
  readonly suppliedBy?: StorefrontPriceProvenance['price'];
}

export const asked = ({ packageOption, quantity, unitId, variantId }: ExactPurchase) => {
  const exact = { authority: STOREFRONT_DISPLAY_PRICE_REQUEST.authority, quantity, unitId, variantId };
  return packageOption === undefined ? exact : { ...exact, packageOptionId: packageOption.packageDefinitionId };
};

const priceNotices = {
  PRICE_CONFIGURATION_ERROR: storefrontNotice('PRICE_CONFIGURATION_ERROR'),
  PRICE_CONTEXT_CONFLICT: storefrontNotice('PRICE_CONTEXT_CONFLICT'),
  PRICE_NOT_APPLICABLE: storefrontNotice('PRICE_NOT_APPLICABLE'),
  PRICE_STALE: storefrontNotice('PRICE_STALE'),
  PRICE_TEMPORARILY_UNAVAILABLE: storefrontNotice('PRICE_TEMPORARILY_UNAVAILABLE'),
} as const;

const withoutAmount = (
  purchase: ExactPurchase,
  outcome: Exclude<StorefrontPrice['outcome'], 'PRICED'>,
  noticeCode: keyof typeof priceNotices,
): PricedPurchase => ({
  notices: [priceNotices[noticeCode]],
  price: { ...asked(purchase), outcome },
});

/** A price an owner stated without an amount: the owner's capability is named, unlike an unverified price. */
const statedWithoutAmount = (
  purchase: ExactPurchase,
  outcome: Exclude<StorefrontPrice['outcome'], 'PRICED'>,
  noticeCode: keyof typeof priceNotices,
  suppliedBy: NonNullable<PricedPurchase['suppliedBy']>,
): PricedPurchase => ({ ...withoutAmount(purchase, outcome, noticeCode), suppliedBy });

/** No Current decision: the price is not verified now, which says nothing about whether one exists. */
const unansweredPrice = (purchase: ExactPurchase): PricedPurchase =>
  withoutAmount(purchase, 'INDETERMINATE', 'PRICE_TEMPORARILY_UNAVAILABLE');

const catalogRef = (resourceType: string, resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});

/** Catalog's answer about the asked quantity: priceable as asked, never priceable as asked, or not verifiable now. */
type PricingCatalogQuantityHandoff = typeof PricingCatalogQuantityHandoffSchema.Type;
type QuantityPreparation =
  | { readonly handoff: PricingCatalogQuantityHandoff; readonly status: 'PRICEABLE' }
  | { readonly status: 'UNPRICEABLE' }
  | { readonly status: 'UNVERIFIED' };

type PreparedQuantityView = (typeof QuantityPreparationViewResponseSchema.Type)['items'][number];

/**
 * What Catalog's handoff means for the asked purchase. `INVALID`, and a quantity Catalog would round, convert or count
 * differently, can never price this purchase (no price, not a retry hint); `UNVERIFIABLE` and `STALE` may on a later read.
 */
export const classifyQuantityPreparation = (
  prepared: PreparedQuantityView,
  purchase: ExactPurchase,
): Effect.Effect<QuantityPreparation, Schema.SchemaError> => {
  if (prepared.status === 'INVALID') {
    return Effect.succeed({ status: 'UNPRICEABLE' });
  }
  if (prepared.status !== 'READY') {
    return Effect.succeed({ status: 'UNVERIFIED' });
  }
  return Schema.decodeUnknownEffect(PricingCatalogQuantityHandoffSchema)(prepared).pipe(
    Effect.map((handoff): QuantityPreparation =>
      // A rounded, converted or differently counted quantity would price another purchase than the asked one.
      handoff.unitRef.resourceId === purchase.unitId && sameAmount(handoff.quantity.resulting, purchase.quantity)
        ? { handoff, status: 'PRICEABLE' }
        : { status: 'UNPRICEABLE' },
    ),
  );
};

const quantityQuestion = (tenantId: string, purchase: ExactPurchase) => {
  const loose = {
    productRef: {
      ...catalogRef('commerce.catalog.product', purchase.productId, tenantId),
      resourceType: 'commerce.catalog.product' as const,
    },
    variantRef: {
      ...catalogRef('commerce.catalog.variant', purchase.variantId, tenantId),
      resourceType: 'commerce.catalog.variant' as const,
    },
  };
  const packOf = ({ packageDefinitionId, revision }: PurchasedPack) => {
    const optionRef = {
      ...catalogRef('commerce.catalog.package-definition', packageDefinitionId, tenantId),
      resourceType: 'commerce.catalog.package-definition' as const,
    };
    return { contentRevision: { resourceRef: optionRef, revision }, optionRef };
  };
  const { packageOption } = purchase;
  return {
    amount: purchase.quantity,
    purpose: 'PRICING' as const,
    selection: packageOption === undefined ? loose : { ...loose, packageOption: packOf(packageOption) },
  };
};

/** Each independently assessed handoff must be for the selection at that position, in this Tenant. */
export const prepareQuantities = Effect.fn('StorefrontPrice.prepareQuantities')(function* prepare(
  channel: PriceChannel,
  purchases: readonly ExactPurchase[],
) {
  const delegation = yield* channel.delegate('catalog');
  const { items } = yield* executeQuantityPreparationViewWithAuthorization(
    { items: purchases.map((purchase) => quantityQuestion(channel.tenantId, purchase)) },
    delegation.authorization,
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(Effect.provideContext(channelOutboundTransport));
  return yield* Effect.forEach(
    purchases,
    (purchase, index) => {
      const prepared = items[index];
      if (items.length !== purchases.length || prepared === undefined) {
        return Effect.succeed({ status: 'UNVERIFIED' } as const);
      }
      if (prepared.status === 'READY') {
        const { packageOption, productRef, variantRef } = prepared.selection;
        if (
          productRef.tenantId !== channel.tenantId ||
          variantRef.tenantId !== channel.tenantId ||
          productRef.resourceId !== purchase.productId ||
          variantRef.resourceId !== purchase.variantId ||
          packageOption?.optionRef.resourceId !== purchase.packageOption?.packageDefinitionId ||
          packageOption?.contentRevision.revision !== purchase.packageOption?.revision
        ) {
          return Effect.succeed({ status: 'UNVERIFIED' } as const);
        }
      }
      return classifyQuantityPreparation(prepared, purchase).pipe(
        Effect.catchTag('SchemaError', () => Effect.succeed({ status: 'UNVERIFIED' } as const)),
      );
    },
    { concurrency: 1 },
  );
});

/**
 * The Pricing owner outcome of the one line asked, kept as the owner stated it. `evaluatedAt` is the instant Pricing
 * states it decided; an owner that states none leaves the operation time Pricing was asked to decide at.
 */
export const projectPricingDecision = (
  purchase: ExactPurchase,
  operationTime: string,
  decision: CurrentPricingDecisionResponse,
): PricedPurchase => {
  const component = mapPricingOutcome(decision.outcome);
  if (component.status === 'UNRESOLVED') {
    // Pricing's own "cannot be verified now" supplies no value, so it names no owner.
    return component.priceOutcome === 'INDETERMINATE'
      ? withoutAmount(purchase, component.priceOutcome, component.noticeCode)
      : statedWithoutAmount(
          purchase,
          component.priceOutcome,
          component.noticeCode,
          STOREFRONT_OWNER_CAPABILITIES.price,
        );
  }
  const line = decision.outcome === 'PRICE_RESOLVED' ? decision.result.lines[0] : undefined;
  if (
    decision.outcome !== 'PRICE_RESOLVED' ||
    decision.result.lines.length !== 1 ||
    line === undefined ||
    line.occurrenceId !== STOREFRONT_DISPLAY_PRICE_REQUEST.occurrenceId
  ) {
    return unansweredPrice(purchase);
  }
  const { amount, currencyCode } = line.publishedPreTaxAmount;
  return {
    notices: [],
    price: {
      ...asked(purchase),
      amount,
      currencyCode,
      evaluatedAt: decision.evaluatedAt ?? operationTime,
      outcome: 'PRICED',
      taxBasis: STOREFRONT_DISPLAY_PRICE_REQUEST.monetaryBoundary,
    },
    suppliedBy: STOREFRONT_OWNER_CAPABILITIES.price,
  };
};

const askPrice = Effect.fn('StorefrontPrice.ask')(function* ask<PricingError>(
  channel: PriceChannel,
  purchase: ExactPurchase,
  context: IssuedPriceContext,
  pricing: Effect.Effect<StorefrontOwnerDelegation, PricingError>,
) {
  const [preparation] = yield* prepareQuantities(channel, [purchase]);
  if (preparation?.status === 'UNPRICEABLE') {
    return {
      priced: statedWithoutAmount(
        purchase,
        'NO_PRICE',
        'PRICE_NOT_APPLICABLE',
        STOREFRONT_OWNER_CAPABILITIES.priceQuantity,
      ),
    };
  }
  if (preparation?.status !== 'PRICEABLE') {
    return { priced: unansweredPrice(purchase) };
  }
  const { handoff } = preparation;
  // Pricing prices only at the instant Catalog assessed the quantity; the context, issued before, covers it.
  const operationTime = handoff.evidence.assessedAt;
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
          catalog: handoff,
          occurrenceId: STOREFRONT_DISPLAY_PRICE_REQUEST.occurrenceId,
          pricingBasis: {
            quantity: STOREFRONT_DISPLAY_PRICE_REQUEST.pricingBasisQuantity,
            unitRef: handoff.unitRef,
          },
        },
      ],
      monetaryBoundary: STOREFRONT_DISPLAY_PRICE_REQUEST.monetaryBoundary,
      operationTime,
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
  return { handoff, priced: projectPricingDecision(purchase, operationTime, decision) };
});

export const remainingUntil = (finishBy: number) =>
  Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, finishBy - now)));

/** One answer of the price owners, with what a price with Tax is asked about. */
interface AnsweredPrice {
  readonly context?: IssuedPriceContext;
  readonly handoff?: PricingCatalogQuantityHandoff;
  readonly priced: PricedPurchase;
}

/**
 * The visitor's price with Tax beside the price before it. It is added only for a Guest, and no refusal, failure or
 * late answer of its owners takes the price already verified away.
 */
const statedWithTax = Effect.fnUntraced(function* withTax(
  channel: PriceChannel,
  purchase: ExactPurchase,
  { context, handoff, priced }: AnsweredPrice,
  finishBy: number,
) {
  const { price } = priced;
  if (price.outcome !== 'PRICED' || handoff === undefined || context?.purchasingContext.subject.kind !== 'GUEST') {
    return priced;
  }
  const remaining = yield* remainingUntil(finishBy);
  const taxInclusive = yield* readTaxInclusivePrice(channel, purchase, context, handoff, price).pipe(
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The price with Tax was not answered', { failure: _tag })),
    Effect.orElseSucceed(() => Option.none()),
  );
  return Option.match(taxInclusive, {
    onNone: () => priced,
    onSome: (stated): PricedPurchase => ({ ...priced, price: { ...price, taxInclusive: stated } }),
  });
});

/**
 * The price beside an answer that stands without it: a refusal, a failure or an answer later than `finishBy` leaves it
 * unverified. `pricing` is the credential Pricing is asked with: the storefront's, or the signed-in customer's own.
 */
export const readOptionalPrice = Effect.fn('StorefrontPrice.readOptional')(function* readOptional<
  ContextError extends { readonly _tag: string },
>(
  channel: PriceChannel,
  purchase: ExactPurchase,
  context: Effect.Effect<Option.Option<IssuedPriceContext>, ContextError>,
  pricing: Effect.Effect<StorefrontOwnerDelegation, StorefrontProblem>,
  finishBy: number,
) {
  const remaining = yield* remainingUntil(finishBy);
  const unanswered = (): AnsweredPrice => ({ priced: unansweredPrice(purchase) });
  const answered = yield* context.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(unanswered()),
        onSome: (issued) =>
          askPrice(channel, purchase, issued, pricing).pipe(
            Effect.map((answer): AnsweredPrice => ({ ...answer, context: issued })),
          ),
      }),
    ),
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The price was not answered', { failure: _tag })),
    Effect.orElseSucceed(unanswered),
  );
  return yield* statedWithTax(channel, purchase, answered, finishBy);
});

const isProblem = Schema.is(StorefrontProblemSchema);

/**
 * The price a standalone Pricing read states: it is not optional beside anything, so Pricing's outcome is kept, a
 * failure is the declared refusal of the whole operation, and only an owner that did not answer in time is unverified.
 */
export const readStandalonePrice = Effect.fn('StorefrontPrice.readStandalone')(function* readStandalone(
  channel: PriceChannel,
  purchase: ExactPurchase,
  context: IssuedPriceContext,
  pricing: Effect.Effect<StorefrontOwnerDelegation, StorefrontProblem>,
  finishBy: number,
) {
  const remaining = yield* remainingUntil(finishBy);
  return yield* askPrice(channel, purchase, context, pricing).pipe(
    Effect.map(({ priced }) => priced),
    Effect.timeoutOrElse({
      duration: Duration.millis(remaining),
      orElse: () => Effect.succeed(unansweredPrice(purchase)),
    }),
    Effect.catch((error) =>
      isProblem(error)
        ? Effect.fail(error)
        : Effect.logWarning('The price was not answered').pipe(
            Effect.andThen(refuseOwnerFailure(channel, mapOwnerReadFailure(error))),
          ),
    ),
  );
});
