import "server-only";
import { feedMarketOf, marketPages } from "@/feeds/market-pages";
import type { SitemapPage } from "@/feeds/market-pages";
import { resolveActiveStorefrontMarket } from "@/ontos/market";
import { DEFAULT_MARKET_LOCALE } from "@/ontos/market-locale";
import { resolveStorefrontMarket } from "./markets";

/** The pages of every live market, each with its alternates in the markets that list the same page (hreflang). */
export const sitemapPages = async (): Promise<SitemapPage[]> => {
  const { live } = await resolveStorefrontMarket(DEFAULT_MARKET_LOCALE);
  const markets = await Promise.all(
    live.map(async ({ locale }) => {
      const resolution = await resolveActiveStorefrontMarket(locale);
      return resolution.kind === "live"
        ? { locale, pages: await marketPages(feedMarketOf(resolution.market)) }
        : { locale, pages: new Map<string, string>() };
    }),
  );
  const keys = new Set(markets.flatMap(({ pages }) => [...pages.keys()]));
  return [...keys].flatMap((key) => {
    const alternates = Object.fromEntries(
      markets.flatMap(({ locale, pages }) => {
        const path = pages.get(key);
        return path === undefined ? [] : [[locale, path] as const];
      }),
    );
    return Object.values(alternates).map((path) => ({ alternates, path }));
  });
};
