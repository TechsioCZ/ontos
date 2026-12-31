import "server-only";
import { hasSeveralMarkets } from "@/brand/market-policy";
import { resolveActiveStorefrontMarket } from "@/ontos/market";
import { DEFAULT_MARKET_LOCALE } from "@/ontos/market-locale";
import { createSharedReader } from "@/ontos/shared-read";
import { sitemapPages } from "@/sroubshop/sitemap";
import { feedMarketOf, marketPages } from "./market-pages";
import type { SitemapPage } from "./market-pages";

const readPages = async (): Promise<SitemapPage[]> => {
  if (hasSeveralMarkets()) {
    return await sitemapPages();
  }
  const resolution = await resolveActiveStorefrontMarket(DEFAULT_MARKET_LOCALE);
  if (resolution.kind !== "live") {
    return [];
  }
  const pages = await marketPages(feedMarketOf(resolution.market));
  return Array.from(pages.values(), (path) => ({ path }));
};

/** Categories and products change with staff edits and imports; search engines read a sitemap far less often. */
export const SITEMAP_TTL_MS = 60 * 60_000;
const sharedSitemap = createSharedReader<SitemapPage[]>();

/** The sitemap pages, shared by the process for SITEMAP_TTL_MS. */
export const readSitemap = async (): Promise<SitemapPage[]> =>
  await sharedSitemap("sitemap", SITEMAP_TTL_MS, readPages, { ownTurns: true, stale: true });
