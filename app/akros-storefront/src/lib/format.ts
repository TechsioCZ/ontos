import { Schema } from "effect";
import { isString } from "effect/Predicate";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";

/** Currencies a storefront market can sell in (merchandise `MarketSettings.currency`). */
const StoreCurrencySchema = Schema.Literals(["CZK", "EUR", "PLN"]);
export type StoreCurrency = typeof StoreCurrencySchema.Type;
export const isStoreCurrency = Schema.is(StoreCurrencySchema);
const isPriceMinor = Schema.is(Schema.Int);

/** How a market shows money: its currency and its primary locale (`cs`, `sk`, `en`, …). */
export interface MoneyFormat {
  currency: StoreCurrency;
  locale: string;
}
/** The Czech market (and every surface rendered outside a market, e.g. isolated component tests). */
export const CZK_MONEY: MoneyFormat = { currency: "CZK", locale: "cs-CZ" };

export const formatPrice = (priceMinor: number, money: MoneyFormat = CZK_MONEY) =>
  new Intl.NumberFormat(money.locale, {
    currency: money.currency,
    minimumFractionDigits: 2,
    style: "currency",
  }).format(priceMinor / 100);

/** Narrow currency symbol of a market (`Kč`, `€`, `zł`) for labels such as „Cena od (Kč)“. */
export const currencySymbol = (money: MoneyFormat = CZK_MONEY) =>
  new Intl.NumberFormat(money.locale, {
    currency: money.currency,
    currencyDisplay: "narrowSymbol",
    style: "currency",
  })
    .formatToParts(0)
    .find((part) => part.type === "currency")?.value ?? money.currency;

/** Same no-price wording as the product card and detail (Czech; markets word it with `t.product.priceUnavailable`). */
export const PRICE_UNAVAILABLE_LABEL = cs.product.priceUnavailable;

/**
 * Why an offer has no price, as a language-neutral code (the catalog projection runs once per market and is
 * cached across languages): `missing-price`, `zero-price`, `missing-currency` or `currency:<ISO code>`.
 * Render it with `priceUnavailableText` in the request's language.
 */
export type PriceUnavailableReason =
  | "missing-price"
  | "zero-price"
  | "missing-currency"
  | `currency:${string}`;

const missingPrice = "missing-price";
const zeroPrice = "zero-price";

/** Reason code of an owner price (`undefined` = sellable in the market currency). */
export const priceUnavailableCode = (
  gross: number | undefined,
  net: number | undefined,
  currency: string | undefined,
  money: MoneyFormat,
): PriceUnavailableReason | undefined => {
  const currencyCode = isString(currency) ? currency.trim().toUpperCase() : "";
  if (currencyCode !== "" && currencyCode !== money.currency) {
    return `currency:${currencyCode}`;
  }
  if (gross === undefined || net === undefined) {
    return missingPrice;
  }
  if (gross <= 0 || net <= 0) {
    return zeroPrice;
  }
  return undefined;
};

/** The reason in the dictionary's language; any non-code text is shown as it is. */
export const priceUnavailableText = (
  reason: string,
  t: Dictionary = cs,
  money: MoneyFormat = CZK_MONEY,
): string => {
  const words = t.product.priceReason;
  const value = reason.trim();
  if (value === missingPrice) {
    return words.missingPrice;
  }
  if (value === zeroPrice) {
    return words.zeroPrice;
  }
  if (value === "missing-currency") {
    return words.missingCurrency;
  }
  if (value.startsWith("currency:")) {
    return words.unsupportedCurrency(value.slice("currency:".length), currencySymbol(money));
  }
  return value;
};

export interface OfferPriceInput {
  currency: unknown;
  priceIsFrom?: boolean;
  priceMinor: unknown;
  priceUnavailableReason?: string;
}

export type OfferPrice =
  | { available: true; label: string }
  | { available: false; label: string; reason: string };

/**
 * Display price of one offer (e.g. a header-search suggestion). A missing, zero or non-integer price, or one in
 * another currency than the market's, is never formatted as „0,00 Kč“ or a foreign amount: it becomes
 * „Cena není dostupná“ (in the dictionary's language) with the reason.
 */
export const describeOfferPrice = (
  { currency, priceIsFrom = false, priceMinor, priceUnavailableReason }: OfferPriceInput,
  money: MoneyFormat = CZK_MONEY,
  t: Dictionary = cs,
): OfferPrice => {
  const unavailable = (reason: string): OfferPrice => ({
    available: false,
    label: t.product.priceUnavailable,
    reason: priceUnavailableText(reason, t, money),
  });
  const reason = priceUnavailableReason?.trim() ?? "";
  if (reason !== "") {
    return unavailable(reason);
  }
  if (currency !== money.currency) {
    const currencyCode = isString(currency) ? currency.trim().toUpperCase() : "";
    return unavailable(currencyCode === "" ? "missing-currency" : `currency:${currencyCode}`);
  }
  if (!isPriceMinor(priceMinor)) {
    return unavailable(missingPrice);
  }
  if (priceMinor <= 0) {
    return unavailable(zeroPrice);
  }
  const prefix = priceIsFrom ? `${t.product.from} ` : "";
  return { available: true, label: `${prefix}${formatPrice(priceMinor, money)}` };
};

/**
 * Kilograms with the source precision (up to six decimals), e.g. „0,0034 kg“. Unknown, zero or invalid weights
 * return `null` so callers never show them as a zero weight. `locale` follows the market (`money.locale`).
 */
export const formatWeight = (weightKg?: number, locale = "cs-CZ") =>
  weightKg !== undefined && Number.isFinite(weightKg) && weightKg > 0
    ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(weightKg)} kg`
    : null;
