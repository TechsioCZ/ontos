import type { Operation } from "@ontos/storefront-runtime";
import { renderOperation } from "./render-operation";
import "server-only";
import { headers } from "next/headers";
import { cache } from "react";
import { dictionaryFor } from "@/i18n";
import type { MoneyFormat } from "@/lib/format";
import { localeDictionary, RequestError } from "./http";
import {
  createMarketReadOperation,
  resolveActiveStorefrontMarket,
  resolveStorefrontMarket,
  selectMarketEntry,
} from "./market";
import type {
  ActiveMarket,
  MarketReadOperation,
  MarketResolution,
  MarketSelection,
  StorefrontMarketEntry,
} from "./market";
import type { ClientMarket } from "./market-context";
import { localizeHref, MARKET_LOCALE_HEADER, STORE_PATH_HEADER } from "./market-locale";

/**
 * The market of this request. Pages get the locale header from the proxy (derived from the path, any
 * browser value is overwritten); API routes get it from the browser and it only selects a market that the
 * owners resolve here. One resolution per server render.
 */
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
  const requestHeaders = await headers();
  return await resolveStorefrontMarket(
    requestHeaders.get(MARKET_LOCALE_HEADER) ?? "",
    marketReadsFor(renderOperation()),
  );
});

const requireActiveMarket = <M>(resolution: MarketSelection<M>, locale: string | null): M => {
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
  const requestHeaders = await headers();
  const locale = requestHeaders.get(MARKET_LOCALE_HEADER);
  const resolution = await resolveActiveStorefrontMarket(locale ?? "", operation);
  return requireActiveMarket(resolution, locale);
};

/** The live directory association, before any Merchandise offer is read. */
export const getActiveMarketEntry = async (
  operation: MarketReadOperation,
): Promise<StorefrontMarketEntry> => {
  const requestHeaders = await headers();
  const locale = requestHeaders.get(MARKET_LOCALE_HEADER);
  const selection = selectMarketEntry(locale ?? "", await operation.directory());
  return requireActiveMarket(selection, locale);
};

/** Currency and locale of the request market's prices (server components). */
export const getMoney = async (): Promise<MoneyFormat> => {
  const market = await getActiveMarket();
  return { currency: market.currency, locale: market.formatLocale };
};

/** The proxy sets the exact requested language. Content needs no currency or market switcher. */
export const getStoreLocale = async () => {
  const requestHeaders = await headers();
  return requestHeaders.get(MARKET_LOCALE_HEADER) ?? "";
};

/** Storefront path of this page request without the locale (set by the proxy). */
export const getStorePath = async () => {
  const requestHeaders = await headers();
  return requestHeaders.get(STORE_PATH_HEADER) ?? "/";
};

/** Server-side internal href of the active market (`redirect(await marketHref("/prihlaseni"))`). */
export const marketHref = async (href: string): Promise<string> => {
  const requestHeaders = await headers();
  return localizeHref(href, requestHeaders.get(MARKET_LOCALE_HEADER) ?? undefined);
};

/** UI chrome strings of the request's market locale. */
export const getDictionary = async () => {
  const requestHeaders = await headers();
  return dictionaryFor(requestHeaders.get(MARKET_LOCALE_HEADER) ?? undefined);
};

export const toClientMarket = (
  resolution: Extract<MarketResolution, { kind: "live" }>,
): ClientMarket => ({
  configured: resolution.market.configured,
  countries: resolution.market.countries,
  currency: resolution.market.currency,
  formatLocale: resolution.market.formatLocale,
  live: resolution.live,
  locale: resolution.market.locale,
  marketCode: resolution.market.marketCode,
});
