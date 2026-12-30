import "server-only";
import { publishedPages } from "@/ontos/articles";
import type { ActiveMarket } from "@/ontos/market";
import { localizeHref } from "@/ontos/market-href";
import { eachCardPage, readCategories } from "./catalog-walk";
import type { FeedMarket } from "./catalog-walk";

/** One page of the sitemap. */
export interface SitemapPage {
  /** ŠroubShop: locale → the same page in every live market that has it, including the page's own. */
  alternates?: Readonly<Record<string, string>>;
  path: string;
}

/** A live market with the currency and id its feeds and sitemap are read in. */
export const feedMarketOf = ({ currency, locale, marketId }: ActiveMarket): FeedMarket =>
  marketId === undefined ? { currency, locale } : { currency, locale, marketId };

/**
 * The homepage, every published page, category and product page of one market, by page key (`home`, `category:<id>`,
 * `product:<id>`): its public path. The feeds' owner read limit bounds the reads.
 */
export const marketPages = async (market: FeedMarket): Promise<Map<string, string>> => {
  const pages = new Map<string, string>();
  const add = (key: string, internal: string) => {
    pages.set(key, localizeHref(internal, market.locale));
  };
  add("home", "/");
  const [content, categories] = await Promise.all([
    publishedPages(market.locale),
    readCategories(market),
    eachCardPage(market, (products) => {
      for (const product of products) {
        add(`product:${product.id}`, `/produkt/${encodeURIComponent(product.slug)}`);
      }
    }),
  ]);
  for (const { contentId, slug } of content) {
    add(`page:${contentId}`, `/${slug}`);
  }
  for (const category of categories) {
    add(`category:${category.id}`, `/kategorie/${encodeURIComponent(category.slug)}`);
  }
  return pages;
};
