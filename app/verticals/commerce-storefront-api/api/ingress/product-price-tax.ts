/**
 * The visitor's price with Tax (D27 #1722, #1731; ADR-0036): Catalog states the tax category of the Variant, Pricing
 * the price it publishes to everybody and Tax its gross amount. The edge computes nothing, and states the amount only
 * when the public price before Tax is the one it shows, so the page and the published feed say the same.
 */
import { CatalogTaxCategoryRequestSchema } from '@app/catalog-selection-contracts/catalog-tax-category';
import { executeCatalogTaxCategoryWithAuthorization } from '@app/catalog-selection-contracts/catalog-tax-category/client';
import type {
  StorefrontChannelRequestContext,
  StorefrontOwnerDelegation,
} from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import type { PricingCatalogQuantityHandoff } from '@app/pricing-contracts/pricing-decision';
import { PublicOfferPriceRequestSchema } from '@app/pricing-contracts/public-offer-price';
import { executePublicOfferPriceWithAuthorization } from '@app/pricing-contracts/public-offer-price/client';
import { PublicGrossPriceRequestSchema } from '@app/tax-contracts/public-gross-price';
import { executePublicGrossPriceWithAuthorization } from '@app/tax-contracts/public-gross-price/client';
import { BigDecimal, Effect, Option, Redacted, Schema } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';

export const ownerOptions = (delegation: StorefrontOwnerDelegation) => ({
  baseUrl: delegation.apiBaseUrl,
  compositionRevision: delegation.compositionRevision,
});

export const sameAmount = (left: string, right: string): boolean => {
  const leftValue = BigDecimal.fromString(left);
  const rightValue = BigDecimal.fromString(right);
  return Option.isSome(leftValue) && Option.isSome(rightValue) && BigDecimal.equals(leftValue.value, rightValue.value);
};

type TaxChannel = Pick<StorefrontChannelRequestContext, 'correlationId' | 'delegate'>;

interface TaxedPurchase {
  readonly packageOption?: { readonly packageDefinitionId: string; readonly revision: number } | undefined;
  readonly productId: string;
  readonly unitId: string;
  readonly variantId: string;
}

/** The scope of the decision whose price is shown. */
interface TaxedScope {
  readonly channelId: 'B2B' | 'B2C';
  readonly marketId: string;
}

/** What of Catalog's handoff the public price is asked with: the quantity and the rule of the Unit it is counted in. */
interface QuantifiedPurchase {
  readonly quantity: Pick<PricingCatalogQuantityHandoff['quantity'], 'resulting'>;
  readonly quantityBasis: Pick<PricingCatalogQuantityHandoff['quantityBasis'], 'unitRuleRevision'>;
}

interface ShownPrice {
  readonly amount: string;
  readonly currencyCode: string;
}

/** The pack as Pricing and Tax name it: without the Catalog's own id of its content revision. */
const pricedPack = ({ packageDefinitionId, revision }: NonNullable<TaxedPurchase['packageOption']>) => ({
  packageDefinitionId,
  revision,
});

export const askCategories = Effect.fnUntraced(function* categories(
  channel: TaxChannel,
  purchases: readonly TaxedPurchase[],
) {
  const request = yield* Schema.decodeUnknownEffect(CatalogTaxCategoryRequestSchema)({
    items: purchases.map(({ packageOption, productId, variantId }) =>
      packageOption === undefined
        ? { productId, variantId }
        : { packageDefinitionId: packageOption.packageDefinitionId, productId, variantId },
    ),
  });
  const delegation = yield* channel.delegate('catalog', 'tenant');
  const { items } = yield* executeCatalogTaxCategoryWithAuthorization(
    request,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(Effect.provideContext(channelOutboundTransport));
  return items.length === purchases.length
    ? items.map((answer, index) => {
        const asked = request.items[index];
        if (answer.outcome !== 'STATED') {
          return answer;
        }
        return answer.productId === asked?.productId &&
          answer.variantId === asked.variantId &&
          answer.packageDefinitionId === asked.packageDefinitionId
          ? answer
          : { outcome: 'INDETERMINATE' as const };
      })
    : [];
});

export const askPublicPrices = Effect.fnUntraced(function* publicPrices(
  channel: TaxChannel,
  purchases: readonly { readonly handoff: QuantifiedPurchase; readonly purchase: TaxedPurchase }[],
  { channelId, marketId }: TaxedScope,
  currencyCode: string,
) {
  const request = yield* Schema.decodeUnknownEffect(PublicOfferPriceRequestSchema)({
    items: purchases.map(
      ({ handoff: { quantity, quantityBasis }, purchase: { packageOption, productId, unitId, variantId } }) => {
        const question = {
          channelId,
          currencyCode,
          marketId,
          productId,
          quantity: quantity.resulting,
          unitId,
          unitRuleRevision: quantityBasis.unitRuleRevision,
          variantId,
        };
        return packageOption === undefined ? question : { ...question, packageOption: pricedPack(packageOption) };
      },
    ),
  });
  const delegation = yield* channel.delegate('pricing');
  const { items } = yield* executePublicOfferPriceWithAuthorization(
    request,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(Effect.provideContext(channelOutboundTransport));
  return items.length === purchases.length ? items : [];
});

type StatedCategory = Extract<Effect.Success<ReturnType<typeof askCategories>>[number], { readonly outcome: 'STATED' }>;
type PublicOfferPrice = Effect.Success<ReturnType<typeof askPublicPrices>>[number];
export type StatedNetPrice = Pick<
  Extract<PublicOfferPrice, { readonly outcome: 'PRICED' }>,
  'netAmount' | 'reduction'
> & { readonly currencyCode: string };
interface TaxQuestion {
  readonly category: StatedCategory;
  readonly net: StatedNetPrice;
  readonly purchase: TaxedPurchase;
}

/** A declared reduction needs continuous category evidence and Tax's own historical gross amount. */
export const askGrossPrices = Effect.fnUntraced(function* grossPrices(
  channel: TaxChannel,
  questions: readonly TaxQuestion[],
) {
  const request = yield* Schema.decodeUnknownEffect(PublicGrossPriceRequestSchema)({
    items: questions.map(
      ({
        category: { category, factRef, factRevisionRef, statedSince },
        net: { currencyCode, netAmount, reduction },
        purchase,
      }) => {
        const sale = {
          category,
          currencyCode,
          factRef,
          factRevisionRef,
          netAmount,
          productId: purchase.productId,
          variantId: purchase.variantId,
        };
        const question =
          purchase.packageOption === undefined ? sale : { ...sale, packageOption: pricedPack(purchase.packageOption) };
        return reduction === undefined || statedSince === undefined
          ? question
          : { ...question, priorPrice: { categoryStatedSince: statedSince, charges: reduction.charges } };
      },
    ),
  });
  const delegation = yield* channel.delegate('tax');
  const { items } = yield* executePublicGrossPriceWithAuthorization(
    request,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(Effect.provideContext(channelOutboundTransport));
  return questions.map(
    ({ net: { currencyCode, reduction } }, index): Extract<StorefrontPrice, { outcome: 'PRICED' }>['taxInclusive'] => {
      const gross = items[index];
      if (items.length !== questions.length || gross?.outcome !== 'GROSS' || gross.currencyCode !== currencyCode) {
        return undefined;
      }
      const { grossAmount: amount, referenceGrossAmount, vatRatePercent } = gross;
      const price = { amount, currencyCode: gross.currencyCode };
      const stated = vatRatePercent === undefined ? price : { ...price, vatRatePercent };
      if (reduction === undefined || referenceGrossAmount === undefined) {
        return stated;
      }
      const { endsAt, startedAt } = reduction;
      const reduced = { referenceAmount: referenceGrossAmount, startedAt };
      return { ...stated, reduction: endsAt === undefined ? reduced : { ...reduced, endsAt } };
    },
  );
});

/**
 * The price with Tax of an amount Pricing itself stated to anyone, as the anonymous page of a public B2B Channel shows
 * it: Catalog's category and Tax's gross amount, none when an owner states no such thing.
 */
export const readGrossOfPublicPrice = Effect.fn('StorefrontPrice.readGrossOfPublic')(function* readGross(
  channel: TaxChannel,
  purchase: TaxedPurchase,
  net: StatedNetPrice,
) {
  const [category] = yield* askCategories(channel, [purchase]);
  if (category?.outcome !== 'STATED') {
    return Option.none();
  }
  const [gross] = yield* askGrossPrices(channel, [{ category, net, purchase }]);
  return Option.fromUndefinedOr(gross);
});

/** The price with Tax of the shown one, or none when an owner states no such thing about it. */
export const readTaxInclusivePrice = Effect.fn('StorefrontPrice.readTaxInclusive')(function* read(
  channel: TaxChannel,
  purchase: TaxedPurchase,
  scope: TaxedScope,
  handoff: QuantifiedPurchase,
  shown: ShownPrice,
) {
  const {
    category: [category],
    net: [net],
  } = yield* Effect.all(
    {
      category: askCategories(channel, [purchase]),
      net: askPublicPrices(channel, [{ handoff, purchase }], scope, shown.currencyCode),
    },
    { concurrency: 2 },
  );
  if (
    category?.outcome !== 'STATED' ||
    net?.outcome !== 'PRICED' ||
    net.currencyCode !== shown.currencyCode ||
    !sameAmount(net.netAmount, shown.amount)
  ) {
    return Option.none();
  }
  const [gross] = yield* askGrossPrices(channel, [{ category, net, purchase }]);
  return Option.fromUndefinedOr(gross);
});
