import "server-only";
import { publishedPages } from "@/ontos/articles";
import { DEFAULT_MARKET_LOCALE, localizeHref } from "@/ontos/market-locale";
import { resolveActiveStorefrontMarket, resolveStorefrontMarket } from "@/ontos/market";
import { createSharedReader } from "@/ontos/shared-read";
import { eachCardPage, readCategories } from "./catalog-walk";
import type { FeedMarket } from "./catalog-walk";

/** One page of the sitemap: its public path and the same page in every live market that has it. */
export interface SitemapPage {
  /** Locale → public path (`/sk/kategoria/…`), including the page's own market. */
  alternates: Readonly<Record<string, string>>;
  path: string;
}

/** Every market a customer can open now, with the currency and market id its feeds are read in. */
export const liveFeedMarkets = async (): Promise<FeedMarket[]> => {
  const { live } = await resolveStorefrontMarket(DEFAULT_MARKET_LOCALE);
  const resolved = await Promise.all(
    live.map(async ({ locale }) => await resolveActiveStorefrontMarket(locale)),
  );
  return resolved.flatMap((resolution) => {
    if (resolution.kind !== "live") {
      return [];
    }
    const { currency, locale, marketId } = resolution.market;
    return [marketId === undefined ? { currency, locale } : { currency, locale, marketId }];
  });
};

/** Page key (`home`, `category:<id>`, `product:<id>`) → locale → public path. */
type Pages = Map<string, Map<string, string>>;
const add = (pages: Pages, key: string, locale: string, internal: string) => {
  const paths = pages.get(key) ?? new Map<string, string>();
  paths.set(locale, localizeHref(internal, locale));
  pages.set(key, paths);
};

/**
 * The homepage, every category and every product page of each live market, each with its alternates in the other
 * markets that list the same category or product (hreflang). The feeds' owner read limit bounds the reads of all
 * markets together.
 */
export const sitemapPages = async (markets: readonly FeedMarket[]): Promise<SitemapPage[]> => {
  const pages: Pages = new Map();
  const listMarket = async (market: FeedMarket) => {
    add(pages, "home", market.locale, "/");
    const [content, categories] = await Promise.all([
      publishedPages(market.locale),
      readCategories(market),
      eachCardPage(market, (products) => {
        for (const product of products) {
          add(
            pages,
            `product:${product.id}`,
            market.locale,
            `/produkt/${encodeURIComponent(product.slug)}`,
          );
        }
      }),
    ]);
    for (const { contentId, slug } of content) {
      add(pages, `page:${contentId}`, market.locale, `/${slug}`);
    }

    for (const category of categories) {
      add(
        pages,
        `category:${category.id}`,
        market.locale,
        `/kategorie/${encodeURIComponent(category.slug)}`,
      );
    }
  };
  await Promise.all(markets.map(listMarket));
  return [...pages.values()].flatMap((paths) => {
    const alternates = Object.fromEntries(paths);
    return [...paths.values()].map((path) => ({ alternates, path }));
  });
};

/** Categories and products change with staff edits and imports; search engines read a sitemap far less often. */
export const SITEMAP_TTL_MS = 60 * 60_000;
const sharedSitemap = createSharedReader<SitemapPage[]>();

/** The sitemap pages of every live market, shared by the process for SITEMAP_TTL_MS. */
export const readSitemap = async (): Promise<SitemapPage[]> =>
  await sharedSitemap(
    "sitemap",
    SITEMAP_TTL_MS,
    async () => await sitemapPages(await liveFeedMarkets()),
    { stale: true },
  );
