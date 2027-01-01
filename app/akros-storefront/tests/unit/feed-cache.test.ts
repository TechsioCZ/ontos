import { describe, expect, it, rstest } from "@rstest/core";
import { FEED_TTL_MS, buildMarketFeeds, marketFeeds } from "@/feeds/feed-cache";
import type { MarketFeeds } from "@/feeds/feed-cache";
import type { FeedItem, FeedMarket, WalkTotals } from "@/feeds/catalog-walk";
import type { FeedContext } from "@/feeds/feed-format";
import { MAX_STALE_MS } from "@/ontos/shared-read";

const market: FeedMarket = { currency: "CZK", locale: "cs" };
const context: FeedContext = {
  brandName: "AKROS",
  channelDescription: "Spojovací materiál",
  currency: "CZK",
  locale: "cs",
  origin: "https://shop.test",
};
const offer: FeedItem = {
  backorder: false,
  categoryTrail: ["Šrouby"],
  currency: "CZK",
  id: "v1",
  inStock: true,
  path: "/produkt/sroub?variantDetail=v1",
  priceMinor: 121,
  productName: "Šroub",
  sku: "S1",
  stockCount: 4,
  title: "Šroub",
};
const totals: WalkTotals = { items: 1, products: 1, variants: 1 };
/** Matches the cache's own retry window (RETRY_AFTER_FAILURE_MS). */
const RETRY_AFTER_FAILURE_MS = 60_000;

const goodWalk = async (_market: FeedMarket, emit: (items: FeedItem[]) => void) => {
  emit([offer]);
  return totals;
};
/** The first page is written, then the owner fails the next one: the build must not replace the last good copy. */
const failingWalk = async (
  _market: FeedMarket,
  emit: (items: FeedItem[]) => void,
): Promise<WalkTotals> => {
  emit([offer]);
  throw new Error("owner read failed");
};

/** Build a feed for `key` with `walk`, as the first request of the key would. */
const startBuild = async (key: string, walk: typeof goodWalk, now: number) => {
  let started: MarketFeeds | undefined;
  marketFeeds(
    key,
    () => {
      started = buildMarketFeeds(market, context, walk, () => now);
      return started;
    },
    now,
  );
  await started?.settled;
  if (started === undefined) {
    throw new Error("no build started");
  }
  return started;
};

describe("feed cache", () => {
  it("runs one build while requests arrive during it, and all of them join that build", async () => {
    const key = "one-build-while-building";
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const slowWalk = async (_market: FeedMarket, emit: (items: FeedItem[]) => void) => {
      await release.promise;
      return await goodWalk(_market, emit);
    };
    // Every request of the key is answered while the walk is still in progress.
    const build = rstest.fn<() => MarketFeeds>(() => buildMarketFeeds(market, context, slowWalk));

    const served = [marketFeeds(key, build), marketFeeds(key, build), marketFeeds(key, build)];

    expect(build).toHaveBeenCalledTimes(1);
    expect(served[1]).toBe(served[0]);
    expect(served[2]).toBe(served[0]);
    release.resolve();
    await served[0]?.settled;
    expect(marketFeeds(key, build)).toBe(served[0]);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("keeps serving the last good copy when a rebuild fails, and backs off before the next walk", async () => {
    const key = "keeps-last-good-copy";
    let now = 0;
    const good = await startBuild(key, goodWalk, now);
    await good.settled;
    expect(good.bodies["heureka.xml"].bytes).toBeDefined();

    // The copy is stale: the rebuild walks, fails on its page, and the old copy keeps being served.
    now = FEED_TTL_MS + 1;
    let failing: MarketFeeds | undefined;
    const build = rstest.fn<() => MarketFeeds>(() => {
      failing = buildMarketFeeds(market, context, failingWalk, () => now);
      return failing;
    });
    expect(marketFeeds(key, build, now)).toBe(good);
    await failing?.settled;
    expect(failing?.bodies["heureka.xml"].failure).toBeInstanceOf(Error);
    expect(good.bodies["heureka.xml"].bytes).toBeDefined();

    // No new walk while the failed one rests, even though the copy is still stale.
    now += RETRY_AFTER_FAILURE_MS - 1;
    expect(marketFeeds(key, build, now)).toBe(good);
    expect(build).toHaveBeenCalledTimes(1);

    // After the rest, the next request starts a new walk.
    now += 2;
    expect(marketFeeds(key, build, now)).toBe(good);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("serves the kept copy at once while the next one is built, then the new one", async () => {
    const key = "serves-while-building";
    const good = await startBuild(key, goodWalk, 0);
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const next = buildMarketFeeds(
      market,
      context,
      async (_market, emit) => {
        await release.promise;
        return await goodWalk(_market, emit);
      },
      () => FEED_TTL_MS,
    );
    const build = rstest.fn<() => MarketFeeds>(() => next);
    expect(marketFeeds(key, build, FEED_TTL_MS - 1)).toBe(good);
    expect(build).not.toHaveBeenCalled();
    expect(marketFeeds(key, build, FEED_TTL_MS)).toBe(good);
    expect(marketFeeds(key, build, FEED_TTL_MS + 1)).toBe(good);
    expect(build).toHaveBeenCalledTimes(1);
    release.resolve();
    await next.settled;
    expect(marketFeeds(key, build, FEED_TTL_MS + 2)).toBe(next);
  });

  it("rests twice as long after each further failure, at most a quarter of an hour", async () => {
    const key = "longer-rests";
    let now = 0;
    let latest = await startBuild(key, failingWalk, now);
    const build = rstest.fn<() => MarketFeeds>(() => {
      latest = buildMarketFeeds(market, context, failingWalk, () => now);
      return latest;
    });
    const served = () => marketFeeds(key, build, now);
    for (const minutes of [1, 2, 4, 8, 15, 15]) {
      const calls = build.mock.calls.length;
      const failedAt = now;
      now = failedAt + minutes * 60_000 - 1;
      expect(served).toThrow(Error);
      expect(build).toHaveBeenCalledTimes(calls);
      now += 1;
      served();
      expect(build).toHaveBeenCalledTimes(calls + 1);
      // oxlint-disable-next-line no-await-in-loop -- each failure follows the one before
      await latest.settled;
    }
  });

  it("never serves a copy whose prices were read ten minutes ago", async () => {
    const key = "too-old";
    await startBuild(key, goodWalk, 0);
    const next = buildMarketFeeds(market, context, failingWalk, () => MAX_STALE_MS);
    expect(marketFeeds(key, () => next, MAX_STALE_MS)).toBe(next);
    await next.settled;
    expect(() => marketFeeds(key, () => next, MAX_STALE_MS + 1)).toThrow(Error);
  });

  it("answers no feed, rather than walking again on every request, when the first walk fails", async () => {
    const key = "first-walk-fails";
    const build = rstest.fn<() => MarketFeeds>(() =>
      buildMarketFeeds(market, context, failingWalk, () => 0),
    );
    const first = marketFeeds(key, build, 0);
    await first.settled;
    expect(() => marketFeeds(key, build, 1)).toThrow(Error);
    expect(() => marketFeeds(key, build, RETRY_AFTER_FAILURE_MS - 1)).toThrow(Error);
    expect(build).toHaveBeenCalledTimes(1);
  });
});
