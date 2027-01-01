"use client";
// Browser side of the active market: the root layout passes the server-resolved market once per document.
// One document never changes its market.
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { createContext, useContext, useState } from "react";
import type { BrandId } from "@/brand/types";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";
import type { MoneyFormat, StoreCurrency } from "@/lib/format";
import { formatPrice, requireCurrency } from "@/lib/format";
import { localizeHref, stripLocale } from "./market-locale";

/** Serializable market summary for the browser (no owner refs, no credentials). */
export interface ClientMarket {
  /** Rendering policy set by the storefront server, never read from a saved cart. */
  brand?: BrandId;
  /** The signed-in visitor buys for a company: net prices first, exact stock per warehouse, cart files. */
  business?: boolean;
  /** That company's name, for its own buyer only. */
  companyName?: string;
  configured: boolean;
  /** Countries the market's orders may be billed and delivered to (market catalog COUNTRY jurisdictions). */
  countries: readonly string[];
  currency: StoreCurrency;
  formatLocale: string;
  locale: string;
  marketCode: string;
}

/** What a shop with more languages than Czech supplies for its pages (only ŠroubShop, see `src/sroubshop`). */
export interface StoreLanguage {
  dictionary: Dictionary;
  localizeHref: (href: string, locale: string) => string;
  stripLocale: (pathname: string) => string;
  /** Header control that opens the same page in another market. */
  switcher: ReactNode;
}
const czech: StoreLanguage = { dictionary: cs, localizeHref, stripLocale, switcher: null };

interface MarketContextValue {
  formatPrice: (priceMinor: number) => string;
  language: StoreLanguage;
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

const marketValue = (
  market: ClientMarket,
  language: StoreLanguage,
  previous?: MarketContextValue,
): MarketContextValue => {
  const { locale } = market;
  const money = { currency: requireCurrency(market.currency), locale: market.formatLocale };
  return {
    formatPrice: (priceMinor) => formatPrice(priceMinor, money),
    language,
    market,
    money,
    storeHref:
      previous?.market.locale === locale
        ? previous.storeHref
        : (href) => language.localizeHref(href, locale),
  };
};

export const MarketProvider = ({
  children,
  language = czech,
  market,
}: {
  children: ReactNode;
  language?: StoreLanguage;
  market: ClientMarket;
}) => {
  const [value, setValue] = useState(() => marketValue(market, language));
  if (value.market !== market) {
    setValue(marketValue(market, language, value));
  }
  return <MarketContext.Provider value={value}>{children}</MarketContext.Provider>;
};

export const useMarket = () => useContext(MarketContext)?.market;
export const useBackorders = () => useMarket()?.brand === "akros";
/** Countries the market's orders may be billed and delivered to. */
export const useMarketCountries = () => useContext(MarketContext)?.market.countries ?? [];
const useLanguage = () => useContext(MarketContext)?.language ?? czech;
/** UI chrome strings of the market locale. */
export const useDictionary = () => useLanguage().dictionary;
export const useMarketSwitcher = (): ReactNode => useLanguage().switcher;
/** Currency and locale of the market's prices. */
export const useMoney = () => usePriceContext().money;
/** Formats a minor-unit amount in the market currency. */
export const useFormatPrice = () => usePriceContext().formatPrice;
/** Prefixes internal hrefs (`/kosik`) with the market locale (`/cs/kosik`). */
export const useStoreHref = () => useContext(MarketContext)?.storeHref ?? unprefixed;
/** The current storefront route without the locale prefix (`/kosik/shrnuti`). */
export const useStorePathname = () => useLanguage().stripLocale(usePathname() ?? "/");
