"use client";
// Browser side of the active market: the root layout passes the server-resolved market once per document.
// Market switches are full page loads, so one document never changes its market.
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { createContext, useContext, useState } from "react";
import type { BrandId } from "@/brand/types";
import type { Dictionary } from "@/i18n";
import { dictionaryFor } from "@/i18n";
import { cs } from "@/i18n/cs";
import type { MoneyFormat, StoreCurrency } from "@/lib/format";
import { formatPrice, requireCurrency } from "@/lib/format";
import { localizeHref, stripLocale } from "./market-locale";

/** Serializable market summary for the browser (no owner refs, no credentials). */
export interface ClientMarket {
  /** Rendering policy set by the storefront server, never read from a saved cart. */
  brand?: BrandId;
  business?: boolean;
  configured: boolean;
  /** Countries the market's orders may be billed and delivered to (market catalog COUNTRY jurisdictions). */
  countries: readonly string[];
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
  market: ClientMarket;
  money: MoneyFormat;
  storeHref: (href: string) => string;
}

const MarketContext = createContext<MarketContextValue | undefined>(undefined);
const unprefixed = (href: string) => href;
const usePriceContext = () => {
  const context = useContext(MarketContext);
  if (!context) {
    throw new Error("MarketProvider is required to display prices");
  }
  return context;
};

const marketValue = (market: ClientMarket, previous?: MarketContextValue): MarketContextValue => {
  const { locale } = market;
  const money = { currency: requireCurrency(market.currency), locale: market.formatLocale };
  return {
    dictionary: dictionaryFor(locale),
    formatPrice: (priceMinor) => formatPrice(priceMinor, money),
    market,
    money,
    storeHref:
      previous?.market.locale === locale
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

export const useMarket = () => useContext(MarketContext)?.market;
export const useBackorders = () => useMarket()?.brand === "akros";
/** Countries the market's orders may be billed and delivered to. */
export const useMarketCountries = () => useContext(MarketContext)?.market.countries ?? [];
/** UI chrome strings of the market locale. */
export const useDictionary = () => useContext(MarketContext)?.dictionary ?? cs;
/** Currency and locale of the market's prices. */
export const useMoney = () => usePriceContext().money;
/** Formats a minor-unit amount in the market currency. */
export const useFormatPrice = () => usePriceContext().formatPrice;
/** Prefixes internal hrefs (`/kosik`) with the market locale (`/sk/kosik`). */
export const useStoreHref = () => useContext(MarketContext)?.storeHref ?? unprefixed;
/** The current storefront route without the locale prefix (`/kosik/shrnuti`). */
export const useStorePathname = () => stripLocale(usePathname() ?? "/");
