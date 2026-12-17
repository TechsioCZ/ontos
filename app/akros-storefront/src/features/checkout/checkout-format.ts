import { requireCurrency } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";

/** Match the design's whole-unit prices while keeping non-zero minor units and allowing line wraps. */
export const formatCheckoutPrice = (priceMinor: number, money: MoneyFormat) =>
  new Intl.NumberFormat(money.locale, {
    currency: requireCurrency(money.currency),
    maximumFractionDigits: 2,
    minimumFractionDigits: priceMinor % 100 === 0 ? 0 : 2,
    style: "currency",
  })
    .format(priceMinor / 100)
    .replaceAll(/[\u00A0\u202F]/gu, " ");

/** The country's name in the market language (`SK` → „Slovensko“ in `cs-CZ`). */
export const formatCountry = (code: string, locale: string) =>
  new Intl.DisplayNames(locale, { type: "region" }).of(code) ?? code;
