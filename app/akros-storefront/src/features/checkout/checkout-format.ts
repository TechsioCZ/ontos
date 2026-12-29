import { requireCurrency } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";
import type { Dictionary } from "@/i18n";

/** Match the design's whole-unit prices while keeping non-zero minor units and allowing line wraps. */
export const formatCheckoutPrice = (priceMinor: number, money: MoneyFormat) => {
  const formatter = new Intl.NumberFormat(money.locale, {
    currency: requireCurrency(money.currency),
    style: "currency",
  });
  const digits = formatter.resolvedOptions().maximumFractionDigits;
  if (digits === undefined) {
    throw new RangeError(`Missing minor unit for ${money.currency}`);
  }
  const scale = 10 ** digits;
  const whole = priceMinor % scale === 0;
  return formatter
    .formatToParts(priceMinor / scale)
    .map(({ type, value }) => (whole && (type === "decimal" || type === "fraction") ? "" : value))
    .join("")
    .replaceAll(/[\u00A0\u202F]/gu, " ");
};

export const formatShippingEstimate = (fromMinor: number, money: MoneyFormat, t: Dictionary) =>
  `${t.product.from} ${formatCheckoutPrice(fromMinor, money)}`;

/** The country's name in the market language (`SK` → „Slovensko“ in `cs-CZ`). */
export const formatCountry = (code: string, locale: string) =>
  new Intl.DisplayNames(locale, { type: "region" }).of(code) ?? code;
