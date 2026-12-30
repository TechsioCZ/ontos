import { currencySymbol } from "@/lib/format";
import type { LiveMarket } from "./markets";

/** „CZ · Kč“, „SK · €“, „EN · €“. */
export const marketLabel = (market: Pick<LiveMarket, "label" | "currency" | "locale">): string => {
  if (market.currency === undefined) {
    return market.label;
  }
  const symbol = currencySymbol({ currency: market.currency, locale: market.locale });
  return `${market.label} · ${symbol}`;
};
