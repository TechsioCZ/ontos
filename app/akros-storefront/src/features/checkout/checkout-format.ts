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
