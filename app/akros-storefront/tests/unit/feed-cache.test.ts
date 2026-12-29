import { describe, expect, it, rstest } from "@rstest/core";
import { FEED_TTL_MS, buildMarketFeeds, marketFeeds } from "@/feeds/feed-cache";
import type { MarketFeeds } from "@/feeds/feed-cache";
import type { FeedItem, FeedMarket, WalkTotals } from "@/feeds/catalog-walk";
import type { FeedContext } from "@/feeds/feed-format";

const market: FeedMarket = { currency: "CZK", locale: "cs" };
const context: FeedContext = {
  brandName: "AKROS",
  channelDescription: "Spojovací materiál",
  currency: "CZK",
  locale: "cs",
  origin: "https://shop.test",
};
const offer: FeedItem = {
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
  await marketFeeds(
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

    const served = await Promise.all([
      marketFeeds(key, build),
      marketFeeds(key, build),
      marketFeeds(key, build),
    ]);

    expect(build).toHaveBeenCalledTimes(1);
    expect(served[1]).toBe(served[0]);
    expect(served[2]).toBe(served[0]);
    release.resolve();
    await served[0]?.settled;
    expect(await marketFeeds(key, build)).toBe(served[0]);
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
    expect(await marketFeeds(key, build, now)).toBe(good);
    await failing?.settled;
    expect(failing?.bodies["heureka.xml"].failure).toBeInstanceOf(Error);
    expect(good.bodies["heureka.xml"].bytes).toBeDefined();

    // No new walk while the failed one rests, even though the copy is still stale.
    now += RETRY_AFTER_FAILURE_MS - 1;
    expect(await marketFeeds(key, build, now)).toBe(good);
    expect(build).toHaveBeenCalledTimes(1);

    // After the rest, the next request starts a new walk.
    now += 2;
    expect(await marketFeeds(key, build, now)).toBe(good);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("answers no feed, rather than walking again on every request, when the first walk fails", async () => {
    const key = "first-walk-fails";
    const build = rstest.fn<() => MarketFeeds>(() =>
      buildMarketFeeds(market, context, failingWalk, () => 0),
    );
    const first = await marketFeeds(key, build, 0);
    await first.settled;
    await expect(marketFeeds(key, build, 1)).rejects.toThrow(Error);
    await expect(marketFeeds(key, build, RETRY_AFTER_FAILURE_MS - 1)).rejects.toThrow(Error);
    expect(build).toHaveBeenCalledTimes(1);
  });
});
