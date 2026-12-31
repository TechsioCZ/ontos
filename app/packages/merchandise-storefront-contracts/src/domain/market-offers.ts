// Per-market product offer and price list of the demo catalog (DESIGN 3.2). Merchandise stores only the opaque
// commerce market reference (`marketId`) and a code snapshot; the market itself is owned by commerce.market-catalog.
// Prices are net first: a market charges the market net of the CZK net (`marketNetMinor`), and shows that net plus VAT.
// Every conversion is exact decimal arithmetic in the market currency's minor units.
import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import { grossUnitPriceMinor } from '@app/shared-contracts/order-line-amounts';
import { Option, Schema } from 'effect';
import { memoize } from 'effect/Function';

/** Opaque reference to a `commerce.market-catalog.market` resource of the same tenant. Never joined here. */
export const MarketIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('MerchandiseMarketId'));
export type MarketId = typeof MarketIdSchema.Type;

/** Snapshot of the market code shown in staff screens and orders. */
export const MarketCodeSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(64));

/** WHOLE_CATALOGUE offers every published product except `offered: false`; SELECTED_PRODUCTS only `offered: true`. */
export const MarketOfferModeSchema = Schema.Literals(['WHOLE_CATALOGUE', 'SELECTED_PRODUCTS']);
export type MarketOfferMode = typeof MarketOfferModeSchema.Type;

export const MarketCurrencySchema = PricingCurrencyCodeSchema;
export type MarketCurrency = typeof MarketCurrencySchema.Type;

const EXCHANGE_RATE_PATTERN = /^\d{1,6}(?:\.\d{1,8})?$/u;

/** Drops trailing fractional zeros and leading integer zeros: `"0.0400"` → `"0.04"`, `"001.50"` → `"1.5"`. */
export const normalizeExchangeRate = (value: string): string => {
  const [whole = '0', fraction = ''] = value.split('.');
  const integer = whole.replace(/^0+(?=\d)/u, '');
  const decimals = fraction.replace(/(?<!0)0+$/u, '');
  return decimals === '' ? integer : `${integer}.${decimals}`;
};

/** Gross CZK × rate = gross market price. A positive decimal string with at most 8 decimals, stored normalized. */
export const ExchangeRateSchema = Schema.Trim.check(
  Schema.isPattern(EXCHANGE_RATE_PATTERN),
  Schema.makeFilter((value: string) =>
    /[1-9]/u.test(value) ? undefined : 'The exchange rate must be greater than zero',
  ),
);

/**
 * The price step of the market, in minor units of its currency (staff settings: „Zaokrouhlení cen“, „100 = na celé
 * koruny, 10 = na 0,10 €“): the step of the unit price WITH VAT a shopper reads and pays. See {@link marketNetMinor}.
 */
export const RoundingMinorSchema = Schema.Int.check(Schema.isBetween({ maximum: 100_000, minimum: 1 }));

export const MarketExceptionCountsSchema = Schema.Struct({
  notOffered: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  offered: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export const MarketSettingsSchema = Schema.Struct({
  currency: MarketCurrencySchema,
  exceptionCounts: MarketExceptionCountsSchema,
  exchangeRate: ExchangeRateSchema,
  marketCode: Schema.String,
  marketId: MarketIdSchema,
  offerMode: MarketOfferModeSchema,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  roundingMinor: RoundingMinorSchema,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type MarketSettings = typeof MarketSettingsSchema.Type;

/** Product detail: the product's offer and price in one configured market of the company. */
export const ProductMarketSchema = Schema.Struct({
  currency: MarketCurrencySchema,
  grossPriceMinor: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  marketCode: Schema.String,
  marketId: MarketIdSchema,
  offered: Schema.Boolean,
});
export type ProductMarket = typeof ProductMarketSchema.Type;

/** Storefront responses: which market the prices are in. `configured: false` = unknown market, no products. */
export const StorefrontMarketSchema = Schema.Struct({
  configured: Schema.Boolean,
  currency: MarketCurrencySchema,
  marketCode: Schema.optionalKey(Schema.String),
  marketId: MarketIdSchema,
});
export type StorefrontMarket = typeof StorefrontMarketSchema.Type;

/** Market snapshot on a storefront order; its amounts are in `currency`. Orders without it are CZK. */
export const OrderMarketSchema = Schema.Struct({
  currency: MarketCurrencySchema,
  exchangeRate: ExchangeRateSchema,
  marketCode: Schema.String,
  marketId: MarketIdSchema,
  roundingMinor: RoundingMinorSchema,
});
export type OrderMarket = typeof OrderMarketSchema.Type;

/** Currency of amounts priced with an optional market (no market: CZK). */
export const currencyOf = (market: Pick<OrderMarket, 'currency'> | undefined): MarketCurrency =>
  market?.currency ?? 'CZK';

const currencyDigits = (formatter: Intl.NumberFormat) =>
  formatter.formatToParts(0).find(({ type }) => type === 'fraction')?.value.length ?? 0;

/** Czech text of an amount (order history, storefront issue messages): `1 290 Kč`, `5,20 €`. */
export const formatMarketMoney = (minor: number, currency: MarketCurrency = 'CZK'): string => {
  const formatter = new Intl.NumberFormat('cs-CZ', { currency, currencyDisplay: 'narrowSymbol', style: 'currency' });
  const digits = currencyDigits(formatter);
  const scale = 10 ** digits;
  return formatter
    .formatToParts(minor / scale)
    .map(({ type, value }) => {
      if (minor % scale === 0 && (type === 'decimal' || type === 'fraction')) {
        return '';
      }
      return type === 'literal' ? ' ' : value;
    })
    .join('');
};

/** The price list part of a market: everything a price conversion needs. */
export interface MarketPricing {
  readonly currency: MarketCurrency;
  readonly exchangeRate: string;
  readonly roundingMinor: number;
}

/** Default offer of a product without an exception. */
export const offeredByDefault = (mode: MarketOfferMode): boolean => mode === 'WHOLE_CATALOGUE';

/** Whether a product is offered: its stored exception when one exists, else the mode default. */
export const isOfferedInMarket = (mode: MarketOfferMode, exception: Option.Option<boolean>): boolean =>
  Option.getOrElse(exception, () => offeredByDefault(mode));

/** Whether `offered` must be stored as an exception (it differs from the mode default). */
export const isMarketException = (mode: MarketOfferMode, offered: boolean): boolean =>
  offered !== offeredByDefault(mode);

const moneyLocale = Object.freeze({ language: 'cs-CZ' });
const minorDigitsIn = ({ language }: typeof moneyLocale, currency: MarketCurrency) =>
  currencyDigits(new Intl.NumberFormat(language, { currency, style: 'currency' }));

/**
 * The minor-unit digits of every currency `Intl` knows, asked once, at the first conversion: a formatter takes tens of
 * microseconds to build, and one catalogue page converts tens of thousands of prices.
 */
const knownMinorDigits = memoize(
  (locale: typeof moneyLocale): ReadonlyMap<MarketCurrency, number> =>
    new Map(Intl.supportedValuesOf('currency').map((currency) => [currency, minorDigitsIn(locale, currency)] as const)),
);

/** Convert the major-unit rate to target minor units per CZK haléř. */
const rateParts = ({ currency, exchangeRate: rate }: MarketPricing) => {
  const digits = knownMinorDigits(moneyLocale).get(currency) ?? minorDigitsIn(moneyLocale, currency);
  const [whole = '0', fraction = ''] = rate.split('.');
  return {
    denominator: 10n ** BigInt(fraction.length + 2),
    numerator: BigInt(`${whole}${fraction}`) * 10n ** BigInt(digits),
  };
};

/** floor(a / b) for b > 0 and any a. */
const floorDiv = (a: bigint, b: bigint): bigint => (a >= 0n ? a / b : -((-a + b - 1n) / b));
const ceilDiv = (a: bigint, b: bigint): bigint => -floorDiv(-a, b);

/**
 * Gross CZK minor → market currency minor, rounded half-up to `roundingMinor`. CZK × 1 / 1 is the identity.
 * A positive catalogue price never rounds to zero in a market currency: the smallest positive step is the floor,
 * so a cheap item stays sellable (e.g. 0.11 Kč at 0.04 and 1 minor step is 0.01 €, not 0.00 €).
 */
export const convertGrossMinor = (grossCzkMinor: number, pricing: MarketPricing): number => {
  if (grossCzkMinor <= 0) {
    return 0;
  }
  const { denominator, numerator } = rateParts(pricing);
  const step = BigInt(pricing.roundingMinor);
  const scaled = BigInt(grossCzkMinor) * numerator;
  const unit = denominator * step;
  // round_half_up(scaled / unit) = floor((2 × scaled + unit) / (2 × unit))
  const steps = floorDiv(2n * scaled + unit, 2n * unit);
  return Number(steps === 0n ? step : steps * step);
};

/**
 * The net a market charges per unit for a CZK net unit price, the one meaning of `roundingMinor` under net first:
 *
 * 1. the CZK net converted at the rate, plus VAT, is rounded half-up to the step (`roundingMinor`), never below one
 *    step, so no priced unit ever sells at zero;
 * 2. the market net is the whole-minor net whose gross (net + VAT, `grossUnitPriceMinor`) is exactly that step price;
 *    where no whole-minor net gives it, the net whose gross is nearest to it (the higher one on a tie).
 *
 * The gross a shopper sees is `grossUnitPriceMinor(marketNetMinor(…), vatRate)`, the price the order charges. A zero or
 * negative net (no price) stays as it is. CZK at rate 1 and step 1 is the identity.
 *
 * Examples at 21 % VAT: ŠroubShop EUR (rate 0.04, step 10): 1,20 Kč → net 0,08 € (gross 0,10 €); 100 Kč → net 3,97 €
 * (gross 4,80 €). AKROS EUR (rate 0.04, step 1): 100 Kč → net 4,00 € (gross 4,84 €).
 */
export const marketNetMinor = (netCzkMinor: number, pricing: MarketPricing, vatRate: number): number => {
  if (netCzkMinor <= 0) {
    return netCzkMinor;
  }
  const { denominator, numerator } = rateParts(pricing);
  const step = BigInt(pricing.roundingMinor);
  // VAT in hundredths of a percent, so the exact gross stays an integer ratio.
  const vat = BigInt(Math.round(vatRate * 100));
  const scaled = BigInt(netCzkMinor) * numerator * (10_000n + vat);
  const unit = denominator * 10_000n * step;
  const steps = floorDiv(2n * scaled + unit, 2n * unit);
  const target = Number((steps < 1n ? 1n : steps) * step);
  // The net whose gross is the target: around target / (1 + rate); the gross grows by at least 1 per net minor.
  const around = Math.floor((target * 100) / (100 + vatRate));
  const distance = (net: number) => Math.abs(grossUnitPriceMinor(net, vatRate) - target);
  let best = Math.max(around - 1, 1);
  for (const net of [around, around + 1, around + 2]) {
    const nearer = distance(net) - distance(best);
    if (net >= 1 && (nearer < 0 || (nearer === 0 && net > best))) {
      best = net;
    }
  }
  return best;
};

/** The gross a market shows and charges per unit for a CZK net unit price: its market net plus VAT. */
export const marketGrossMinor = (netCzkMinor: number, pricing: MarketPricing, vatRate: number): number => {
  const net = marketNetMinor(netCzkMinor, pricing, vatRate);
  return net <= 0 ? net : grossUnitPriceMinor(net, vatRate);
};

/** Storefront price filter bounds in minor units (`minMinor`/`maxMinor` of the storefront catalog query). */
export interface MarketPriceBounds {
  readonly maxMinor?: number;
  readonly minMinor?: number;
}
type WritablePriceBounds = { -readonly [Key in keyof MarketPriceBounds]: MarketPriceBounds[Key] };

/**
 * CZK gross bounds equivalent to market-currency price bounds, so storefront filters stay on the indexed CZK column.
 * `convertGrossMinor` is non-decreasing, so `convert(g) >= min ⟺ g >= minimum` and `convert(g) <= max ⟺ g <= maximum`.
 */
export const czkBoundsForMarket = (bounds: MarketPriceBounds, pricing: MarketPricing): MarketPriceBounds => {
  const { denominator, numerator } = rateParts(pricing);
  const step = BigInt(pricing.roundingMinor);
  // convert(g) = round_half_up(g × n / (d × r)) × r; with x = g × n / (d × r):
  // convert(g) >= min ⟺ round(x) >= k, k = ceil(min / r) ⟺ x >= k - ½ ⟺ g >= (2k - 1) × d × r / (2n)
  // convert(g) <= max ⟺ round(x) <= m, m = floor(max / r) ⟺ x < m + ½ ⟺ g < (2m + 1) × d × r / (2n)
  const lower = (minMinor: number) => {
    if (minMinor <= 0) {
      return 0;
    }
    // Positive CZK prices below one rounding step clamp up to the step, so any positive gross satisfies min <= step.
    if (BigInt(minMinor) <= step) {
      return 1;
    }
    const k = ceilDiv(BigInt(minMinor), step);
    const minimum = ceilDiv((2n * k - 1n) * denominator * step, 2n * numerator);
    return Number(minimum < 0n ? 0n : minimum);
  };
  const upper = (maxMinor: number) => {
    // Zero gross is the only price below one rounding step after conversion; positive prices start at the step.
    if (BigInt(maxMinor) < step) {
      return 0;
    }
    const m = floorDiv(BigInt(maxMinor), step);
    return Number(ceilDiv((2n * m + 1n) * denominator * step, 2n * numerator) - 1n);
  };
  const result: WritablePriceBounds = {};
  if (bounds.minMinor !== undefined) {
    result.minMinor = lower(bounds.minMinor);
  }
  if (bounds.maxMinor !== undefined) {
    result.maxMinor = upper(bounds.maxMinor);
  }
  return result;
};
