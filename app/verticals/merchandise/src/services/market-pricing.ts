// Market projection of storefront product records and orders: prices converted into the market currency
// (shared/domain/market-offers.ts) and the per-market offer a storefront order is checked against.
import { Option } from 'effect';
import type {
  MarketId,
  MarketPricing,
  OrderMarket,
  StorefrontMarket,
} from '@app/merchandise-storefront-contracts/market-offers';
import { convertGrossMinor } from '@app/merchandise-storefront-contracts/market-offers';
import { grossUnitPriceMinor } from '@app/merchandise-storefront-contracts/merchandise-model';
import type {
  ProductRecord,
  SearchVariantOffer,
  VariantRecord,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { firstOrderableQuantity } from '@app/merchandise-storefront-contracts/order-quantity';
import type { OrderQuantityUnit } from '@app/merchandise-storefront-contracts/order-quantity';
import { netOfGrossMinor } from '../../shared/domain/order-totals.ts';
import { netForQuantity } from '../../shared/domain/unit-price.ts';

type PriceTiers = NonNullable<ProductRecord['priceTiers']>;

/**
 * Net first in a market: the CZK net unit price is converted and rounded to the market's `roundingMinor`; that market
 * net is what an order is charged, and the gross shown next to it is that net plus VAT at the product's rate.
 */
const marketNet = (netCzkMinor: number, pricing: MarketPricing) => convertGrossMinor(netCzkMinor, pricing);

/** A tier that shows no price in CZK (a zero gross) shows none in the market either; its net is still converted. */
const tiersIn = (tiers: PriceTiers, pricing: MarketPricing, vatRate: number): PriceTiers =>
  tiers.map((tier) => {
    const net = marketNet(tier.priceExcludingVatMinor, pricing);
    return {
      ...tier,
      priceExcludingVatMinor: net,
      priceMinor: tier.priceMinor <= 0 ? tier.priceMinor : grossUnitPriceMinor(net, vatRate),
    };
  });

/**
 * The market gross of a CZK gross that is a net plus VAT at `vatRate` (a variant's, read without that variant): the net
 * it contains, converted, plus VAT. A zero gross (no price) stays.
 */
const marketGrossOfCzkGross = (grossCzkMinor: number, pricing: MarketPricing, vatRate: number) =>
  grossCzkMinor <= 0
    ? grossCzkMinor
    : grossUnitPriceMinor(marketNet(netOfGrossMinor(grossCzkMinor, vatRate), pricing), vatRate);

/**
 * The market gross a record shows: the market net its first orderable quantity is charged, plus VAT. A record that
 * shows no price in CZK (a zero gross) shows none in the market either.
 */
const shownMarketGross = (
  unit: OrderQuantityUnit & { readonly grossPriceMinor: number; readonly priceTiers?: PriceTiers | undefined },
  netCzkMinor: number,
  pricing: MarketPricing,
  vatRate: number,
) =>
  unit.grossPriceMinor <= 0
    ? unit.grossPriceMinor
    : grossUnitPriceMinor(
        marketNet(netForQuantity(unit.priceTiers, netCzkMinor, firstOrderableQuantity(unit)), pricing),
        vatRate,
      );

const variantIn = <Variant extends VariantRecord>(
  variant: Variant,
  pricing: MarketPricing,
  vatRate: number,
): Variant => {
  const net: Variant = { ...variant, priceMinor: marketNet(variant.priceMinor, pricing) };
  const grossConverted: Variant =
    variant.grossPriceMinor === undefined
      ? net
      : {
          ...net,
          grossPriceMinor: shownMarketGross(
            { ...variant, grossPriceMinor: variant.grossPriceMinor },
            variant.priceMinor,
            pricing,
            vatRate,
          ),
        };
  const converted: Variant =
    variant.originalPriceMinor === undefined
      ? grossConverted
      : { ...grossConverted, originalPriceMinor: convertGrossMinor(variant.originalPriceMinor, pricing) };
  return variant.priceTiers === undefined
    ? converted
    : { ...converted, priceTiers: tiersIn(variant.priceTiers, pricing, vatRate) };
};

/** Match the storefront's minimum-key deduplication and displayed-gross tier lookup AFTER conversion. */
const displayNetOf = (variant: SellableVariantRecord) => {
  if (variant.grossPriceMinor <= 0 || variant.priceMinor <= 0) {
    return Option.none<number>();
  }
  const tiers = [
    {
      minimumQuantity: variant.minimumQuantity ?? 1,
      priceExcludingVatMinor: variant.priceMinor,
      priceMinor: variant.grossPriceMinor,
    },
    ...(variant.priceTiers ?? []).filter((tier) => tier.priceMinor > 0),
  ];
  return Option.fromUndefinedOr(
    [...new Map(tiers.map((tier) => [tier.minimumQuantity, tier] as const)).values()]
      .toSorted((left, right) => left.minimumQuantity - right.minimumQuantity)
      .find((tier) => tier.priceMinor === variant.grossPriceMinor)?.priceExcludingVatMinor,
  );
};

/** A variant whose classification is sellable: it has a gross price. Only such variants reach the storefront. */
export type SellableVariantRecord = VariantRecord & { readonly grossPriceMinor: number };

/** Canonical CZK singleton -> one market-priced offer. Call once, before attaching it to the public product. */
export const searchVariantOffer = (
  source: SellableVariantRecord,
  pricing: Option.Option<MarketPricing>,
  vatRate: number,
): SearchVariantOffer => {
  const variant = Option.match(pricing, {
    onNone: () => source,
    onSome: (market) => variantIn(source, market, vatRate),
  });
  let offer: SearchVariantOffer = {
    availability: variant.availability,
    currency: Option.match(pricing, { onNone: () => 'CZK', onSome: (market) => market.currency }),
    grossPriceMinor: variant.grossPriceMinor,
    id: variant.id,
    name: variant.name,
    priceMinor: variant.priceMinor,
    sku: variant.sku,
    stockOnHand: variant.stockOnHand,
    unit: variant.unit ?? variant.sourceUnit ?? 'ks',
  };
  const displayPriceExcludingVatMinor = displayNetOf(variant);
  if (Option.isSome(displayPriceExcludingVatMinor)) {
    offer = { ...offer, displayPriceExcludingVatMinor: displayPriceExcludingVatMinor.value };
  }
  if (variant.imageSrc !== undefined) {
    offer = { ...offer, imageSrc: variant.imageSrc };
  }
  if (variant.localized !== undefined) {
    offer = { ...offer, localized: variant.localized };
  }
  if (variant.minimumQuantity !== undefined) {
    offer = { ...offer, minimumQuantity: variant.minimumQuantity };
  }
  if (variant.orderQuantityMode !== undefined) {
    offer = { ...offer, orderQuantityMode: variant.orderQuantityMode };
  }
  if (variant.packageQuantity !== undefined) {
    offer = { ...offer, packageQuantity: variant.packageQuantity };
  }
  if (variant.sourceUnit !== undefined) {
    offer = { ...offer, sourceUnit: variant.sourceUnit };
  }
  if (variant.originalPriceMinor !== undefined) {
    offer = { ...offer, originalPriceMinor: variant.originalPriceMinor };
  }
  return offer;
};

/**
 * A product's market gross. A product with real variants shows its variants' lowest gross: the market gross of the
 * variant it came from when the record carries it, else the CZK gross's net converted plus VAT. A product without
 * variants shows the market net its first orderable quantity is charged, plus VAT.
 */
const productMarketGross = (
  record: ProductRecord & { readonly vatRate: number },
  grossCzkMinor: number,
  variantRecords: readonly VariantRecord[] | undefined,
  pricing: MarketPricing,
): number => {
  const hasVariants = (record.variantRecords?.length ?? 0) > 0 || (record.variantSummary?.count ?? 0) > 0;
  if (!hasVariants) {
    return shownMarketGross(
      { ...record, grossPriceMinor: grossCzkMinor },
      record.currentPriceMinor,
      pricing,
      record.vatRate,
    );
  }
  const index = record.variantRecords?.findIndex((variant) => variant.grossPriceMinor === grossCzkMinor) ?? -1;
  return variantRecords?.[index]?.grossPriceMinor ?? marketGrossOfCzkGross(grossCzkMinor, pricing, record.vatRate);
};

/**
 * Every price field of a storefront product in the market currency, net first: net prices and tier nets are converted
 * and rounded to the market's `roundingMinor` (authoritative for the order check), the grosses shown are those nets
 * plus VAT at the product's rate, also for the variant summary's lowest price. A struck-through original price is
 * converted as shown. A product without a rate has no sellable price and keeps none. Price history is never part of a
 * storefront record, and stock value is not a price.
 */
export const productInMarketCurrency = (record: ProductRecord, pricing: MarketPricing): ProductRecord => {
  const { vatRate } = record;
  if (vatRate === undefined) {
    // No rate: nothing of it is sellable, so it shows no gross and no tiers in any market.
    const { grossPriceMinor: _gross, priceTiers: _tiers, ...unpriced } = record;
    const netOnly: ProductRecord = { ...unpriced, currentPriceMinor: marketNet(record.currentPriceMinor, pricing) };
    if (record.variantRecords === undefined) {
      return netOnly;
    }
    return {
      ...netOnly,
      variantRecords: record.variantRecords.map(({ grossPriceMinor: _variantGross, priceTiers: _v, ...variant }) => ({
        ...variant,
        priceMinor: marketNet(variant.priceMinor, pricing),
      })),
    };
  }
  let converted: ProductRecord = { ...record, currentPriceMinor: marketNet(record.currentPriceMinor, pricing) };
  const variantRecords = record.variantRecords?.map((variant) => variantIn(variant, pricing, vatRate));
  if (record.grossPriceMinor !== undefined) {
    converted = {
      ...converted,
      grossPriceMinor: productMarketGross({ ...record, vatRate }, record.grossPriceMinor, variantRecords, pricing),
    };
  }
  if (record.priceTiers !== undefined) {
    converted = { ...converted, priceTiers: tiersIn(record.priceTiers, pricing, vatRate) };
  }
  if (record.originalPriceMinor !== undefined) {
    converted = { ...converted, originalPriceMinor: convertGrossMinor(record.originalPriceMinor, pricing) };
  }
  if (variantRecords !== undefined) {
    converted = { ...converted, variantRecords };
  }
  if (record.variantSummary !== undefined) {
    converted = {
      ...converted,
      variantSummary: {
        ...record.variantSummary,
        // The lowest CZK gross is a variant's net plus VAT at this rate: the market shows that net converted, plus VAT.
        minGrossPriceMinor: record.variantSummary.minGrossPriceMinor.pipe(
          Option.map((minor) => marketGrossOfCzkGross(minor, pricing, vatRate)),
        ),
      },
    };
  }
  return converted;
};

/** The gross a product record shows (in its currency): its own, else the lowest active variant price. */
export const productShownGross = (record: ProductRecord): Option.Option<number> => {
  if (record.grossPriceMinor !== undefined) {
    return Option.some(record.grossPriceMinor);
  }
  let lowest = Option.none<number>();
  for (const variant of record.variantRecords ?? []) {
    const price = variant.grossPriceMinor;
    if (variant.active && price !== undefined) {
      lowest = Option.some(Option.match(lowest, { onNone: () => price, onSome: (other) => Math.min(other, price) }));
    }
  }
  return lowest;
};

/** The storefront `market` field of a configured market. */
export const storefrontMarketOf = (market: OrderMarket): StorefrontMarket => ({
  configured: true,
  currency: market.currency,
  marketCode: market.marketCode,
  marketId: market.marketId,
});

/** The storefront `market` field of a market without settings: CZK, no code, nothing offered. */
export const unconfiguredStorefrontMarket = (marketId: MarketId): StorefrontMarket => ({
  configured: false,
  currency: 'CZK',
  marketId,
});

/** The storefront `market` field of a resolved `storefrontCatalog.marketId`. */
export const storefrontMarketFor = (marketId: MarketId, market: Option.Option<OrderMarket>): StorefrontMarket =>
  Option.match(market, { onNone: () => unconfiguredStorefrontMarket(marketId), onSome: storefrontMarketOf });

/** A storefront order's market as the pure command sees it. */
export type StorefrontOrderMarket =
  | { readonly kind: 'czk' }
  | { readonly kind: 'unavailable'; readonly marketId: MarketId }
  | { readonly kind: 'priced'; readonly market: OrderMarket; readonly offeredProductIds: ReadonlySet<string> };

/**
 * The market of a storefront order: no `marketId` is a CZK order; otherwise only the context persistence resolved for
 * that same market counts, and a market without settings offers nothing.
 */
export const storefrontOrderMarketOf = (
  marketId: MarketId | undefined,
  context: OrderMarketContext | undefined,
): StorefrontOrderMarket => {
  if (marketId === undefined) {
    return { kind: 'czk' };
  }
  const unavailable: StorefrontOrderMarket = { kind: 'unavailable', marketId };
  if (context === undefined || context.marketId !== marketId) {
    return unavailable;
  }
  return Option.match(context.market, {
    onNone: () => unavailable,
    onSome: (market): StorefrontOrderMarket => ({
      kind: 'priced',
      market,
      offeredProductIds: context.offeredProductIds,
    }),
  });
};

/** The price list of a priced storefront order market; CZK orders have none. */
export const pricedMarketOf = (orderMarket: StorefrontOrderMarket): OrderMarket | undefined =>
  orderMarket.kind === 'priced' ? orderMarket.market : undefined;

/** Whether the order's market offers the product (CZK orders offer every sellable product). */
export const offeredInOrderMarket = (orderMarket: StorefrontOrderMarket, productId: string): boolean =>
  orderMarket.kind !== 'priced' || orderMarket.offeredProductIds.has(productId);

/** `{ market }` of a storefront result for a priced order, nothing otherwise. */
export const storefrontMarketField = (market: OrderMarket | undefined) =>
  market === undefined ? {} : { market: storefrontMarketOf(market) };

/**
 * What a storefront order needs from its market, resolved before the pure command runs: the market's price list
 * (none = the market has no settings, nothing is offered) and which of the ordered products it offers.
 */
export interface OrderMarketContext {
  readonly market: Option.Option<OrderMarket>;
  readonly marketId: MarketId;
  readonly offeredProductIds: ReadonlySet<string>;
}
