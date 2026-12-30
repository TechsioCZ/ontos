"use client";
import { useMemo } from "react";
import type { ReactNode } from "react";
import { MarketProvider } from "@/ontos/market-context";
import type { ClientMarket, StoreLanguage } from "@/ontos/market-context";
import { dictionaryFor } from "./dictionaries";
import { localizeHref, stripLocale } from "./market-locale";
import { MarketSwitcher } from "./market-switcher";
import type { LiveMarket } from "./markets";

export interface SroubshopMarketProps {
  children: ReactNode;
  /** Markets a customer can open now (header switcher). */
  live: readonly LiveMarket[];
  market: ClientMarket;
}

/** The market of a ŠroubShop document: the chrome and page words of its language, and the switch to its other markets. */
export const SroubshopMarketProvider = ({ children, live, market }: SroubshopMarketProps) => {
  const { locale } = market;
  const language = useMemo<StoreLanguage>(
    () => ({
      dictionary: dictionaryFor(locale),
      localizeHref,
      stripLocale,
      switcher: <MarketSwitcher live={live} />,
    }),
    [live, locale],
  );
  return (
    <MarketProvider language={language} market={market}>
      {children}
    </MarketProvider>
  );
};
