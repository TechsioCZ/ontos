import type { Operation } from "@ontos/storefront-runtime";
import { renderOperation } from "./render-operation";
import "server-only";
import { headers } from "next/headers";
import { cache } from "react";
import { hasSeveralMarkets } from "@/brand/market-policy";
import { resolveStorefrontMarket } from "@/sroubshop/markets";
import type { MarketResolution } from "@/sroubshop/markets";
import { dictionaryFor } from "@/i18n";
import type { MoneyFormat } from "@/lib/format";
import { localeDictionary, RequestError } from "./http";
import {
  createMarketReadOperation,
  loadMarketDirectory,
  resolveActiveStorefrontMarket,
  selectMarketEntry,
} from "./market";
import type {
  ActiveMarket,
  MarketReadOperation,
  MarketSelection,
  StorefrontMarketEntry,
} from "./market";
import type { ClientMarket } from "./market-context";
import { localizeHref } from "./market-href";
import {
  DEFAULT_MARKET_LOCALE,
  MARKET_LOCALE_HEADER,
  STORE_PATH_HEADER,
  STORE_SEARCH_HEADER,
} from "./market-locale";
import { returnFrom, withReturn } from "./return-address";

/**
 * The market of this request. AKROS always serves its Czech one. A ŠroubShop page gets the locale header from the proxy
 * (derived from the path, any browser value is overwritten); its API routes get it from the browser and it only selects
 * a market that the owners resolve here. One resolution per server render.
 */
export const getStoreLocale = async (): Promise<string> => {
  if (!hasSeveralMarkets()) {
    return DEFAULT_MARKET_LOCALE;
  }
  const requestHeaders = await headers();
  return requestHeaders.get(MARKET_LOCALE_HEADER) ?? "";
};

// API handlers do not have React's render cache. Key promises by the explicit lifetime in both contexts.
const marketReads = new WeakMap<Operation, MarketReadOperation>();
export const marketReadsFor = (operation: Operation): MarketReadOperation => {
  const held = marketReads.get(operation);
  if (held) {
    return held;
  }
  const reads = createMarketReadOperation({ operation });
  marketReads.set(operation, reads);
  return reads;
};
export const getMarketResolution = cache(async (): Promise<MarketResolution> => {
  const locale = await getStoreLocale();
  const reads = marketReadsFor(renderOperation());
  return hasSeveralMarkets()
    ? await resolveStorefrontMarket(locale, reads)
    : { ...(await resolveActiveStorefrontMarket(locale, reads)), live: [] };
});

const requireActiveMarket = <M>(resolution: MarketSelection<M>, locale: string): M => {
  if (resolution.kind === "live") {
    return resolution.market;
  }
  const t = localeDictionary(locale);
  if (resolution.kind === "unknown") {
    throw new RequestError(404, t.server.market.unknown);
  }
  throw new RequestError(409, t.server.market.unavailable);
};

/** The live market of this request; an unknown, missing or inactive market is refused (4xx). */
export const getActiveMarket = async (
  operation: MarketReadOperation = marketReadsFor(renderOperation()),
): Promise<ActiveMarket> => {
  const locale = await getStoreLocale();
  const resolution = await resolveActiveStorefrontMarket(locale, operation);
  return requireActiveMarket(resolution, locale);
};

/**
 * The market a sale is written to. The shared answer can call a suspended market live for ten minutes and Merchandise
 * does not know its state, so the owner is asked now, beside the shared read: a market that is not live, is missing or
 * was replaced takes no order (409), and a failed read is thrown. ŠroubShop keeps its shared answer: a failed or slow
 * directory read would stop orders in its open markets.
 */
export const getSellingMarket = async (operation: Operation): Promise<ActiveMarket> => {
  const reads = marketReadsFor(operation);
  if (hasSeveralMarkets()) {
    return await getActiveMarket(reads);
  }
  const locale = await getStoreLocale();
  const sharedRead = getActiveMarket(reads);
  const currentRead = loadMarketDirectory({ operation });
  await Promise.allSettled([currentRead, sharedRead]);
  const current = selectMarketEntry(locale, await currentRead);
  if (current.kind === "live") {
    const market = await sharedRead;
    if (market.marketId === current.market.marketId) {
      return market;
    }
  }
  const t = localeDictionary(locale);
  throw new RequestError(409, t.server.market.unavailable, "MARKET_UNAVAILABLE");
};

/** The live directory association, before any Merchandise offer is read. */
export const getActiveMarketEntry = async (
  operation: MarketReadOperation,
): Promise<StorefrontMarketEntry> => {
  const locale = await getStoreLocale();
  const selection = selectMarketEntry(locale, await operation.directory());
  return requireActiveMarket(selection, locale);
};

/** Currency and locale of the request market's prices (server components). */
export const getMoney = async (): Promise<MoneyFormat> => {
  const market = await getActiveMarket();
  return { currency: market.currency, locale: market.formatLocale };
};

/** Storefront path of this page request without the locale (set by the proxy). */
export const getStorePath = async () => {
  const requestHeaders = await headers();
  return requestHeaders.get(STORE_PATH_HEADER) ?? "/";
};

/** Server-side internal href of the active market (`redirect(await marketHref("/prihlaseni"))`). */
export const marketHref = async (href: string): Promise<string> =>
  localizeHref(href, await getStoreLocale());

/** The sign-in page (`/prihlaseni`) that brings the visitor back to the page of this request. */
export const signInHref = async (href: string): Promise<string> => {
  const requestHeaders = await headers();
  const path = requestHeaders.get(STORE_PATH_HEADER);
  const search = requestHeaders.get(STORE_SEARCH_HEADER) ?? "";
  return await marketHref(withReturn(href, path === null ? undefined : returnFrom(path, search)));
};

/** UI chrome strings of the request's market locale. */
export const getDictionary = async () => dictionaryFor(await getStoreLocale());

export const toClientMarket = (
  resolution: Extract<MarketResolution, { kind: "live" }>,
): ClientMarket => ({
  configured: resolution.market.configured,
  countries: resolution.market.countries,
  currency: resolution.market.currency,
  formatLocale: resolution.market.formatLocale,
  locale: resolution.market.locale,
  marketCode: resolution.market.marketCode,
});
