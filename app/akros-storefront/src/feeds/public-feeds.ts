import "server-only";
import { brandLocale, getBrand } from "@/brand";
import { getBrandId } from "@/brand/market-policy";
import { inChannel } from "@/ontos/channel";
import { resolveActiveStorefrontMarket } from "@/ontos/market";
import { DEFAULT_MARKET_LOCALE } from "@/ontos/market-locale";
import type { FeedMarket } from "./catalog-walk";
import { buildMarketFeeds, marketFeeds } from "./feed-cache";
import type { FeedContext } from "./feed-format";
import { feedMarketOf } from "./market-pages";

/** The AKROS feeds name the public shop, whichever host answers them. */
export const AKROS_ORIGIN = "https://akros.cz";

const contextOf = (origin: string, market: FeedMarket): FeedContext => {
  const brand = getBrand();
  return {
    brandName: brand.name,
    channelDescription: brand.metadata.description[brandLocale(market.locale)],
    currency: market.currency,
    locale: market.locale,
    origin,
  };
};

/** The kept feeds of a market with links to `origin`. Call it in the B2C channel: feeds carry public prices only. */
export const publicFeeds = (market: FeedMarket, origin: string) =>
  marketFeeds(`${origin} ${market.locale} ${market.marketId ?? ""} ${market.currency}`, () =>
    buildMarketFeeds(market, contextOf(origin, market)),
  );

/** Starts a new build of the Czech AKROS feeds when the kept ones are due, so no crawler waits for the catalogue. */
export const refreshAkrosFeeds = async (): Promise<void> => {
  if (getBrandId() !== "akros") {
    return;
  }
  await inChannel("B2C", async () => {
    const resolution = await resolveActiveStorefrontMarket(DEFAULT_MARKET_LOCALE);
    if (resolution.kind === "live") {
      publicFeeds(feedMarketOf(resolution.market), AKROS_ORIGIN);
    }
  });
};
