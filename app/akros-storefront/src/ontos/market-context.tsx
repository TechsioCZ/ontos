"use client";
// Browser side of the active market: the root layout passes the server-resolved market once per document.
// Market switches are full page loads, so one document never changes its market.
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { createContext, useContext, useState } from "react";
import type { Dictionary } from "@/i18n";
import { dictionaryFor } from "@/i18n";
import { cs } from "@/i18n/cs";
import type { MoneyFormat, StoreCurrency } from "@/lib/format";
import { CZK_MONEY, formatPrice } from "@/lib/format";
import { localizeHref, stripLocale } from "./market-locale";

/** Serializable market summary for the browser (no owner refs, no credentials). */
export interface ClientMarket {
  configured: boolean;
  currency: StoreCurrency;
  formatLocale: string;
  /** Markets a customer can open now (header switcher). */
  live: readonly { currency?: StoreCurrency; label: string; locale: string; marketCode: string }[];
  locale: string;
  marketCode: string;
}

interface MarketContextValue {
  dictionary: Dictionary;
  formatPrice: (priceMinor: number) => string;
  /** Undefined outside a market (isolated component tests): links stay unprefixed, money is CZK. */
  market?: ClientMarket;
  money: MoneyFormat;
  storeHref: (href: string) => string;
}

const MarketContext = createContext<MarketContextValue>({
  dictionary: cs,
  formatPrice: (priceMinor) => formatPrice(priceMinor, CZK_MONEY),
  money: CZK_MONEY,
  storeHref: (href) => href,
});

const marketValue = (market: ClientMarket, previous?: MarketContextValue): MarketContextValue => {
  const { locale } = market;
  const money = { currency: market.currency, locale: market.formatLocale };
  return {
    dictionary: dictionaryFor(locale),
    formatPrice: (priceMinor) => formatPrice(priceMinor, money),
    market,
    money,
    storeHref:
      previous?.market?.locale === locale
        ? previous.storeHref
        : (href) => localizeHref(href, locale),
  };
};

export const MarketProvider = ({
  children,
  market,
}: {
  children: ReactNode;
  market: ClientMarket;
}) => {
  const [value, setValue] = useState(() => marketValue(market));
  if (value.market !== market) {
    setValue(marketValue(market, value));
  }
  return <MarketContext.Provider value={value}>{children}</MarketContext.Provider>;
};

export const useMarket = () => useContext(MarketContext).market;
/** UI chrome strings of the market locale. */
export const useDictionary = () => useContext(MarketContext).dictionary;
/** Currency and locale of the market's prices. */
export const useMoney = () => useContext(MarketContext).money;
/** Formats a minor-unit amount in the market currency. */
export const useFormatPrice = () => useContext(MarketContext).formatPrice;
/** Prefixes internal hrefs (`/kosik`) with the market locale (`/sk/kosik`). */
export const useStoreHref = () => useContext(MarketContext).storeHref;
/** The current storefront route without the locale prefix (`/kosik/shrnuti`). */
export const useStorePathname = () => stripLocale(usePathname() ?? "/");
