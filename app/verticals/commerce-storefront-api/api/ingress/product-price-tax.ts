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

const askCategory = Effect.fnUntraced(function* category(
  channel: TaxChannel,
  { packageOption, productId, variantId }: TaxedPurchase,
) {
  const loose = { productId, variantId };
  const request = yield* Schema.decodeUnknownEffect(CatalogTaxCategoryRequestSchema)(
    packageOption === undefined ? loose : { ...loose, packageDefinitionId: packageOption.packageDefinitionId },
  );
  // Catalog facts belong to the Tenant: the owner admits no selling company on this Read.
  const delegation = yield* channel.delegate('catalog', 'tenant');
  return yield* executeCatalogTaxCategoryWithAuthorization(
    request,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(Effect.provideContext(channelOutboundTransport));
});

export const askPublicPrice = Effect.fnUntraced(function* publicPrice(
  channel: TaxChannel,
  { packageOption, productId, unitId, variantId }: TaxedPurchase,
  { channelId, marketId }: TaxedScope,
  { quantity, quantityBasis }: QuantifiedPurchase,
  currencyCode: string,
) {
  const loose = {
    channelId,
    currencyCode,
    marketId,
    productId,
    quantity: quantity.resulting,
    unitId,
    unitRuleRevision: quantityBasis.unitRuleRevision,
    variantId,
  };
  const request = yield* Schema.decodeUnknownEffect(PublicOfferPriceRequestSchema)(
    packageOption === undefined ? loose : { ...loose, packageOption: pricedPack(packageOption) },
  );
  const delegation = yield* channel.delegate('pricing');
  return yield* executePublicOfferPriceWithAuthorization(
    request,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(Effect.provideContext(channelOutboundTransport));
});

type StatedCategory = Extract<Effect.Success<ReturnType<typeof askCategory>>, { readonly outcome: 'STATED' }>;

type PublicOfferPrice = Effect.Success<ReturnType<typeof askPublicPrice>>;

/** The net price Pricing stated to anyone, with the declared reduction it states beside it, if any. */
export type StatedNetPrice = Pick<
  Extract<PublicOfferPrice, { readonly outcome: 'PRICED' }>,
  'netAmount' | 'reduction'
> & {
  readonly currencyCode: string;
};

/**
 * The amount with Tax that Tax computes from the stated net amount, or none when it states none. A declared reduction is
 * stated only with the reference amount Tax computes for the period before it.
 */
const askGross = Effect.fnUntraced(function* askTaxInclusive(
  channel: TaxChannel,
  purchase: TaxedPurchase,
  { category, factRef, factRevisionRef, statedSince }: StatedCategory,
  { currencyCode, netAmount, reduction }: StatedNetPrice,
) {
  // Without a statement of since when the category holds, no earlier price can be computed with it.
  const priorPrice =
    reduction === undefined || statedSince === undefined
      ? undefined
      : { categoryStatedSince: statedSince, charges: reduction.charges };
  const loose = {
    category,
    currencyCode,
    factRef,
    factRevisionRef,
    netAmount,
    productId: purchase.productId,
    variantId: purchase.variantId,
  };
  const asked = priorPrice === undefined ? loose : { ...loose, priorPrice };
  const request = yield* Schema.decodeUnknownEffect(PublicGrossPriceRequestSchema)(
    purchase.packageOption === undefined ? asked : { ...asked, packageOption: pricedPack(purchase.packageOption) },
  );
  const delegation = yield* channel.delegate('tax');
  const gross = yield* executePublicGrossPriceWithAuthorization(
    request,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    ownerOptions(delegation),
  ).pipe(Effect.provideContext(channelOutboundTransport));
  if (gross.outcome !== 'GROSS' || gross.currencyCode !== currencyCode) {
    return Option.none();
  }
  const { grossAmount: amount, referenceGrossAmount, vatRatePercent } = gross;
  const stated = {
    amount,
    currencyCode: gross.currencyCode,
    ...(vatRatePercent === undefined ? undefined : { vatRatePercent }),
  };
  if (reduction === undefined || referenceGrossAmount === undefined) {
    return Option.some(stated);
  }
  const { endsAt, startedAt } = reduction;
  const reduced = { referenceAmount: referenceGrossAmount, startedAt };
  return Option.some({ ...stated, reduction: endsAt === undefined ? reduced : { ...reduced, endsAt } });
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
  const category = yield* askCategory(channel, purchase);
  return category.outcome === 'STATED' ? yield* askGross(channel, purchase, category, net) : Option.none();
});

/** The price with Tax of the shown one, or none when an owner states no such thing about it. */
export const readTaxInclusivePrice = Effect.fn('StorefrontPrice.readTaxInclusive')(function* read(
  channel: TaxChannel,
  purchase: TaxedPurchase,
  scope: TaxedScope,
  handoff: QuantifiedPurchase,
  shown: ShownPrice,
) {
  const { category, net } = yield* Effect.all(
    {
      category: askCategory(channel, purchase),
      net: askPublicPrice(channel, purchase, scope, handoff, shown.currencyCode),
    },
    { concurrency: 2 },
  );
  if (
    category.outcome !== 'STATED' ||
    net.outcome !== 'PRICED' ||
    net.currencyCode !== shown.currencyCode ||
    !sameAmount(net.netAmount, shown.amount)
  ) {
    return Option.none();
  }
  return yield* askGross(channel, purchase, category, net);
});
