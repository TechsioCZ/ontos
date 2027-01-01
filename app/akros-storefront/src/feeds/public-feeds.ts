import "server-only";
import { randomUUID } from "node:crypto";
import {
  AKROS_PUBLIC_ORIGIN,
  EffectiveFeedsSchema,
  FEED_NAMES,
  defaultFeedSettings,
} from "@app/merchandise-storefront-contracts/feed-settings";
import type {
  EffectiveFeedSettings,
  FeedName,
  StorefrontFeedRunRequestSchema,
} from "@app/merchandise-storefront-contracts/feed-settings";
import { createOperation } from "@ontos/storefront-runtime";
import { Schema } from "effect";
import { brandLocale, getBrand } from "@/brand";
import { getBrandId } from "@/brand/market-policy";
import { inChannel } from "@/ontos/channel";
import { resolveActiveStorefrontMarket } from "@/ontos/market";
import { DEFAULT_MARKET_LOCALE } from "@/ontos/market-locale";
import { searchMemoryFilled } from "@/ontos/catalog-turn";
import { getConfig } from "@/ontos/config";
import { storefrontAction, storefrontRead } from "@/ontos/gateway";
import { storefrontRuntime } from "@/ontos/runtime";
import type { FeedMarket } from "./catalog-walk";
import { buildFeeds, refreshFeeds, servedFeed } from "./feed-cache";
import type { FeedBody, FeedPlan } from "./feed-cache";
import type { FeedContext } from "./feed-format";
import type { FeedRunReport } from "./feed-selection";
import { feedMarketOf } from "./market-pages";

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

/** After a start the search memory goes first: a build waits for it, and requests meanwhile join that build. */
const feedTurn = async <A>(walk: () => Promise<A>): Promise<A> => {
  await searchMemoryFilled();
  return await walk();
};

const settingsAnswer = Schema.decodeUnknownEffect(
  Schema.Struct({ storefrontFeeds: EffectiveFeedsSchema }),
);

/** The settings in force of every feed; the defaults before any market exists. */
const feedSettings = async (
  marketId: string | undefined,
): Promise<readonly EffectiveFeedSettings[]> => {
  const { appId } = getConfig();
  if (marketId === undefined) {
    return FEED_NAMES.map((feed) => ({ ...defaultFeedSettings(appId), feed }));
  }
  const answer = await storefrontRead("/currency-aware/merchandise/records", {
    view: { storefront: true, storefrontFeeds: { marketId, storefrontAppId: appId } },
  });
  const { storefrontFeeds } = await storefrontRuntime.runPromise(settingsAnswer(answer));
  return storefrontFeeds;
};

/** What every switched-on feed of the market is built with now; a feed without a known origin is left out. */
const feedPlans = async (market: FeedMarket, ownOrigin?: string): Promise<FeedPlan[]> => {
  const settings = await feedSettings(market.marketId);
  return settings.flatMap((feed) => {
    const origin =
      feed.sourceOrigin ?? (feed.sourceDomain === "public" ? AKROS_PUBLIC_ORIGIN : ownOrigin);
    return feed.active && origin !== undefined
      ? [{ context: contextOf(origin, market), feed: feed.feed, settings: feed }]
      : [];
  });
};

/** Tells OntOS how the build of a feed ended. Without a market there is nowhere to keep it. */
const recordRun =
  ({ marketId }: FeedMarket) =>
  async (feed: FeedName, run: FeedRunReport): Promise<void> => {
    if (marketId === undefined) {
      return;
    }
    const operation = storefrontRuntime.runSync(createOperation());
    try {
      await storefrontAction(
        "/merchandise/feed-runs",
        { feed, marketId, run } satisfies typeof StorefrontFeedRunRequestSchema.Encoded,
        `sf-feed-run-${randomUUID()}`,
        { operation },
      );
    } finally {
      operation.dispose();
    }
  };

/** Starts the builds that are due now. Call it in the B2C channel: feeds carry public prices only. */
const refreshMarketFeeds = (market: FeedMarket, plans: readonly FeedPlan[]) => {
  refreshFeeds(market, plans, (due) =>
    buildFeeds(market, due, { record: recordRun(market), turn: feedTurn }),
  );
};

/** One feed of a market, `undefined` while it is switched off. Call it in the B2C channel. */
export const publicFeed = async (
  market: FeedMarket,
  feed: FeedName,
  ownOrigin: string,
): Promise<FeedBody | undefined> => {
  const plans = await feedPlans(market, ownOrigin);
  const plan = plans.find((candidate) => candidate.feed === feed);
  if (plan === undefined) {
    return undefined;
  }
  refreshMarketFeeds(market, plans);
  return servedFeed(market, plan);
};

/** Starts a new build of the Czech AKROS feeds that are due, so no crawler waits for the catalogue. */
export const refreshAkrosFeeds = async (): Promise<void> => {
  if (getBrandId() !== "akros") {
    return;
  }
  await inChannel("B2C", async () => {
    const resolution = await resolveActiveStorefrontMarket(DEFAULT_MARKET_LOCALE);
    if (resolution.kind === "live") {
      const market = feedMarketOf(resolution.market);
      refreshMarketFeeds(market, await feedPlans(market));
    }
  });
};
