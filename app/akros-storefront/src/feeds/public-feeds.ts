import "server-only";
import { randomUUID } from "node:crypto";
import {
  AKROS_PUBLIC_ORIGIN,
  EffectiveFeedSettingsSchema,
  FEED_NAMES,
  defaultFeedSettings,
} from "@app/merchandise-storefront-contracts/feed-settings";
import type {
  EffectiveFeedSettings,
  FeedName,
  StorefrontFeedRunRequestSchema,
} from "@app/merchandise-storefront-contracts/feed-settings";
import { createOperation } from "@ontos/storefront-runtime";
import { Console, Option, Schema } from "effect";
import { brandLocale, getBrand } from "@/brand";
import { getBrandId } from "@/brand/market-policy";
import type { BrandId } from "@/brand/types";
import { inChannel } from "@/ontos/channel";
import { resolveActiveStorefrontMarket } from "@/ontos/market";
import { DEFAULT_MARKET_LOCALE } from "@/ontos/market-locale";
import { searchMemoryFilled } from "@/ontos/catalog-turn";
import { getConfig } from "@/ontos/config";
import { storefrontAction, storefrontRead } from "@/ontos/gateway";
import { storefrontRuntime } from "@/ontos/runtime";
import type { FeedMarket } from "./catalog-walk";
import { buildFeeds, messageOf, refreshFeeds, servedFeed } from "./feed-cache";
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

/** A request waits no longer than this for the settings; then the last good ones apply. */
const SETTINGS_TIMEOUT_MS = 3000;
const settingsAnswer = Schema.decodeUnknownEffect(
  Schema.Struct({ storefrontFeeds: Schema.Array(Schema.Unknown) }),
);
const isEntry = Schema.is(Schema.Struct({ feed: Schema.String }));
const settingsOf = Schema.decodeUnknownOption(EffectiveFeedSettingsSchema);

// The feed route and the instrumentation hook are separate bundles of one process.
const SETTINGS_KEPT = Symbol.for("ontos.akros-storefront.feed-settings");
// SAFETY: this module alone initializes the process-wide SETTINGS_KEPT symbol with the declared type.
const store = globalThis as typeof globalThis & {
  [SETTINGS_KEPT]?: Map<string, EffectiveFeedSettings>;
};
store[SETTINGS_KEPT] ??= new Map();
/** The last settings of each feed of each market that were read and understood. */
const lastGood = store[SETTINGS_KEPT];

/** The saved settings of the market's feeds, not decoded yet; `undefined` when OntOS did not answer them in time. */
const readEntries = async (
  marketId: string,
  appId: string,
): Promise<readonly unknown[] | undefined> => {
  const operation = storefrontRuntime.runSync(createOperation({ timeoutMs: SETTINGS_TIMEOUT_MS }));
  try {
    const answer = await storefrontRead(
      "/currency-aware/merchandise/records",
      { view: { storefront: true, storefrontFeeds: { marketId, storefrontAppId: appId } } },
      { operation },
    );
    const { storefrontFeeds } = await storefrontRuntime.runPromise(settingsAnswer(answer));
    return storefrontFeeds;
  } catch (error) {
    storefrontRuntime.runSync(
      Console.error("[AKROS] feed settings not read", `market=${marketId}`, messageOf(error)),
    );
    return undefined;
  } finally {
    operation.dispose();
  }
};

/** The settings in force of every feed: as saved now, else the last good ones, else the defaults. */
const feedSettings = async (marketId: string | undefined) => {
  const { appId } = getConfig();
  const entries = marketId === undefined ? undefined : await readEntries(marketId, appId);
  return FEED_NAMES.map((feed) => {
    const key = `${appId} ${marketId ?? ""} ${feed}`;
    const read = settingsOf(entries?.find((entry) => isEntry(entry) && entry.feed === feed));
    if (Option.isSome(read)) {
      lastGood.set(key, read.value);
    }
    return {
      notes:
        entries !== undefined && Option.isNone(read)
          ? ["The saved feed settings are not valid; the last valid ones or the defaults apply"]
          : [],
      settings: lastGood.get(key) ?? { ...defaultFeedSettings(appId), feed },
    };
  });
};

/** The public address of each brand's shop. ŠroubShop is a demo without its own domain: its stage address. */
const PUBLIC_ORIGINS = {
  akros: AKROS_PUBLIC_ORIGIN,
  sroubshop: "https://ontos-stage-shop.web-revolution.cz",
} as const satisfies Readonly<Record<BrandId, string>>;

/** Links lead only to the brand's public shop or to this environment's configured one, never to a requested host. */
const linkOrigin = ({ sourceDomain, sourceOrigin }: EffectiveFeedSettings) => {
  const publicOrigin = PUBLIC_ORIGINS[getBrandId()];
  const { shopOrigin } = getConfig();
  const wanted = sourceOrigin ?? (sourceDomain === "public" ? publicOrigin : shopOrigin);
  return wanted !== undefined && (wanted === publicOrigin || wanted === shopOrigin)
    ? { notes: [], origin: wanted }
    : {
        notes: [
          `The source domain ${wanted ?? "of this environment"} is not approved; links lead to ${publicOrigin}`,
        ],
        origin: publicOrigin,
      };
};

/** What every switched-on feed of the market is built with now. */
const feedPlans = async (market: FeedMarket): Promise<FeedPlan[]> => {
  const feeds = await feedSettings(market.marketId);
  return feeds.flatMap(({ notes, settings }) => {
    if (!settings.active) {
      return [];
    }
    const link = linkOrigin(settings);
    return [
      {
        context: contextOf(link.origin, market),
        feed: settings.feed,
        notes: [...notes, ...link.notes],
        settings,
      },
    ];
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
): Promise<FeedBody | undefined> => {
  const plans = await feedPlans(market);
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
