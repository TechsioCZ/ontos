import { DateTime, Option, Result, Schema } from "effect";
import { beforeEach, describe, expect, it } from "@rstest/core";
import {
  FeedExcludedItemsSchema,
  StorefrontFeedRunRequestSchema,
  defaultFeedSettings,
} from "@app/merchandise-storefront-contracts/feed-settings";
import type {
  EffectiveFeedSettings,
  FeedName,
} from "@app/merchandise-storefront-contracts/feed-settings";
import { buildFeeds, refreshFeeds, servedFeed } from "@/feeds/feed-cache";
import type { FeedBuild, FeedPlan } from "@/feeds/feed-cache";
import type { FeedItem, FeedMarket, FeedOffer, WalkTotals } from "@/feeds/catalog-walk";
import { feedRunRequest } from "@/feeds/feed-selection";
import type { FeedRunReport } from "@/feeds/feed-selection";

const MINUTE = 60_000;
const INTERVAL = 15 * MINUTE;
const item: FeedItem = {
  backorder: false,
  categoryTrail: ["Šrouby"],
  currency: "CZK",
  id: "v1",
  inStock: true,
  minimumQuantity: 1,
  path: "/produkt/sroub?variantDetail=v1",
  priceMinor: 121,
  productName: "Šroub",
  sku: "S1",
  stockCount: 4,
  title: "Šroub",
  unit: "ks",
  unitPriceMinor: 121,
};
const offer: FeedOffer = {
  categoryIds: ["c1"],
  content: Result.succeed(item),
  name: "Šroub",
  productId: "p1",
  sku: "S1",
  variantId: "v1",
};
const totals: WalkTotals = { items: 1, products: 1, variants: 1 };

const planOf = (feed: FeedName, settings: Partial<EffectiveFeedSettings> = {}): FeedPlan => ({
  context: {
    brandName: "AKROS",
    channelDescription: "Spojovací materiál",
    countries: ["CZ"],
    currency: "CZK",
    locale: "cs",
    origin: "https://shop.test",
  },
  feed,
  settings: { ...defaultFeedSettings("akros-storefront"), feed, ...settings },
});

const requested = (at: number) =>
  planOf("heureka.xml", { runRequestedAt: DateTime.makeUnsafe(at) });

type Walk = (market: FeedMarket, emit: (offers: FeedOffer[]) => void) => Promise<WalkTotals>;
const goodWalk: Walk = async (_market, emit) => {
  emit([offer]);
  return totals;
};
/** The first page is written, then the owner fails the next one: the build must not replace the last good copy. */
const failingWalk: Walk = async (_market, emit) => {
  emit([offer]);
  throw new Error("owner read failed");
};

let market: FeedMarket;
let now: number;
let walk: Walk;
/** The feeds of each build, in order. */
let builds: FeedName[][];
let latest: readonly FeedBuild[];
let runs: [FeedName, FeedRunReport][];
let marketNumber = 0;

const refresh = (...plans: FeedPlan[]) => {
  refreshFeeds(
    market,
    plans,
    (due) => {
      builds.push(due.map(({ feed }) => feed));
      latest = buildFeeds(market, due, {
        now: () => now,
        record: async (feed, run) => {
          runs.push([feed, run]);
        },
        walk,
      });
      return latest;
    },
    now,
  );
};
const ended = async () => {
  await Promise.all(latest.map(async ({ settled }) => await settled));
};
const served = (plan: FeedPlan) => servedFeed(market, plan, now);

beforeEach(() => {
  marketNumber += 1;
  // Kept feeds are process-wide: each test has its own market.
  market = { currency: "CZK", locale: "cs", marketId: `market-${marketNumber}` };
  now = 0;
  walk = goodWalk;
  builds = [];
  latest = [];
  runs = [];
});

it("keeps the largest whole sample that fits the feed request in UTF-8, not just its character count", () => {
  const request = {
    feed: "heureka.xml",
    marketId: "71000000-0000-4000-8000-000000000025",
    run: {
      counts: { excluded: 0, offers: 0, problems: 250, products: 250 },
      failure: "Šroub".repeat(100),
      finishedAt: "2027-01-01T00:01:00Z",
      problems: Array.from({ length: 100 }, (_, i) => ({
        name: '鋼"'.repeat(100),
        productId: `p${i}`,
        reason: "NO_PUBLIC_PRICE" as const,
        sku: "ř\\".repeat(60),
        variantId: "v1",
      })),
      result: "FAILED",
      startedAt: "2027-01-01T00:00:00Z",
    },
  } satisfies typeof StorefrontFeedRunRequestSchema.Encoded;
  const sample = (length: number) => ({
    ...request,
    run: { ...request.run, problems: request.run.problems.slice(0, length) },
  });
  const sent = feedRunRequest(request);
  const kept = sent.run.problems.length;
  expect(kept).toBeGreaterThan(0);
  expect(sent).toEqual(sample(kept));
  expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThanOrEqual(65_536);
  expect(Buffer.byteLength(JSON.stringify(sample(kept + 1)))).toBeGreaterThan(65_536);
  expect(Option.isSome(Schema.decodeUnknownOption(StorefrontFeedRunRequestSchema)(sent))).toBe(
    true,
  );
  expect(feedRunRequest(sample(1))).toEqual(sample(1));
});

describe("feed cache", () => {
  const google = planOf("google.xml");
  const heureka = planOf("heureka.xml");
  const zbozi = planOf("zbozi.xml");
  const excluding = planOf("heureka.xml", {
    excludedItems: Schema.decodeSync(FeedExcludedItemsSchema)([{ productId: "p1" }]),
  });

  it("builds the due feeds in one walk, which every request meanwhile joins", async () => {
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    walk = async (at, emit) => {
      await release.promise;
      return await goodWalk(at, emit);
    };
    refresh(google, heureka, zbozi);
    const body = served(google);
    refresh(google, heureka, zbozi);
    expect(served(google)).toBe(body);
    expect(builds).toEqual([["google.xml", "heureka.xml", "zbozi.xml"]]);
    release.resolve();
    await ended();
    refresh(google, heureka, zbozi);
    expect(served(google)).toBe(body);
    expect(builds).toHaveLength(1);
  });

  it("keeps each feed for its own interval, up to a day, past the former ten minutes", async () => {
    const daily = planOf("google.xml", { refreshMinutes: 24 * 60 });
    refresh(daily, heureka);
    await ended();
    const first = served(daily);
    now = INTERVAL - 1;
    refresh(daily, heureka);
    expect(builds).toHaveLength(1);
    now = INTERVAL;
    refresh(daily, heureka);
    expect(builds[1]).toEqual(["heureka.xml"]);
    await ended();
    now = 24 * 60 * MINUTE - 1;
    refresh(daily);
    expect(builds).toHaveLength(2);
    expect(served(daily)).toBe(first);
    now += 1;
    refresh(daily);
    expect(builds[2]).toEqual(["google.xml"]);
  });

  it("serves the kept copy while the next one is built, then the new one", async () => {
    refresh(heureka);
    await ended();
    const good = served(heureka);
    now = INTERVAL;
    refresh(heureka);
    expect(served(heureka)).toBe(good);
    await ended();
    expect(served(heureka)).not.toBe(good);
    expect(served(heureka).bytes).toBeDefined();
  });

  it("fails one feed alone", async () => {
    // Only Google writes the description of the channel; only its document breaks.
    const broken: FeedPlan = {
      ...google,
      context: {
        ...google.context,
        get channelDescription(): string {
          throw new Error("no description");
        },
      },
    };
    refresh(broken, heureka, zbozi);
    await ended();
    expect(() => served(broken)).toThrow(Error);
    expect(served(heureka).bytes).toBeDefined();
    expect(served(zbozi).bytes).toBeDefined();
    expect(
      Object.fromEntries(runs.map(([feed, { failure, result }]) => [feed, failure ?? result])),
    ).toEqual({
      "google.xml": "no description",
      "heureka.xml": "SUCCEEDED",
      "zbozi.xml": "SUCCEEDED",
    });
    // Only the failed one is tried again after its rest.
    now = MINUTE;
    refresh(broken, heureka, zbozi);
    expect(builds[1]).toEqual(["google.xml"]);
  });

  it("keeps the last good copy when a rebuild fails, until it has missed a whole interval", async () => {
    refresh(heureka);
    await ended();
    const good = served(heureka);
    walk = failingWalk;
    now = INTERVAL;
    refresh(heureka);
    await ended();
    expect(served(heureka)).toBe(good);
    now += MINUTE - 1;
    refresh(heureka);
    expect(builds).toHaveLength(2);
    now = 2 * INTERVAL - 1;
    expect(served(heureka)).toBe(good);
    now += 1;
    expect(() => served(heureka)).toThrow(Error);
  });

  it("rests twice as long after each further failure, at most a quarter of an hour", async () => {
    walk = failingWalk;
    refresh(heureka);
    await ended();
    for (const minutes of [1, 2, 4, 8, 15, 15]) {
      const before = builds.length;
      now += minutes * MINUTE - 1;
      refresh(heureka);
      expect(() => served(heureka)).toThrow(Error);
      expect(builds).toHaveLength(before);
      now += 1;
      refresh(heureka);
      expect(builds).toHaveLength(before + 1);
      // oxlint-disable-next-line no-await-in-loop -- each failure follows the one before
      await ended();
    }
  });

  it("never serves an item excluded since, also when the rebuild fails", async () => {
    refresh(heureka);
    await ended();
    const good = served(heureka);
    walk = failingWalk;
    now = MINUTE;
    refresh(excluding);
    expect(served(excluding)).not.toBe(good);
    await ended();
    expect(() => served(excluding)).toThrow(Error);
    // The failed build already knew of the exclusion, so the next one waits for its rest.
    refresh(excluding);
    expect(builds).toHaveLength(2);
    walk = goodWalk;
    now += MINUTE;
    refresh(excluding);
    await ended();
    expect(served(excluding).bytes).toBeDefined();
    expect(runs.at(-1)?.[1].counts).toMatchObject({ excluded: 1, offers: 0 });
    // Taken back, the item is only missing until the next build: the copy stays.
    expect(served(heureka)).toBe(served(excluding));
  });

  it("replaces a running build when an item is excluded meanwhile", async () => {
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    walk = async (at, emit) => {
      await release.promise;
      return await goodWalk(at, emit);
    };
    refresh(heureka);
    const [outdated] = latest;
    expect(() => served(excluding)).toThrow(Error);
    walk = goodWalk;
    refresh(excluding);
    await ended();
    const replaced = served(excluding);
    expect(replaced.bytes).toBeDefined();
    release.resolve();
    await outdated?.settled;
    expect(served(excluding)).toBe(replaced);
    expect(replaced).not.toBe(outdated?.body);
  });

  it("builds a requested feed without waiting for its interval or the rest after a failure", async () => {
    refresh(google, heureka);
    await ended();
    now = MINUTE;
    walk = failingWalk;
    refresh(google, requested(MINUTE - 1));
    expect(builds[1]).toEqual(["heureka.xml"]);
    await ended();
    // That run answered the request, although it failed.
    now += 1;
    refresh(google, requested(MINUTE - 1));
    expect(builds).toHaveLength(2);
    refresh(google, requested(now));
    expect(builds[2]).toEqual(["heureka.xml"]);
  });
});

describe("feed run", () => {
  it("lists at most a hundred problems, missing offers before incomplete ones, and counts all", async () => {
    const offers = Array.from({ length: 150 }, (_, index) => ({
      ...offer,
      variantId: `v${index}`,
    }));
    const unpriced: FeedOffer = {
      ...offer,
      content: Result.fail("NO_PUBLIC_PRICE"),
      variantId: "unpriced",
    };
    walk = async (_market, emit) => {
      emit(offers);
      emit([unpriced]);
      return { items: 150, products: 1, variants: 151 };
    };
    refresh(planOf("heureka.xml"));
    await ended();
    const [[, run]] = runs;
    expect(run.counts).toEqual({ excluded: 0, offers: 150, problems: 151, products: 1 });
    expect(run.problems).toHaveLength(100);
    expect(run.problems[0]).toMatchObject({ reason: "NO_PUBLIC_PRICE", variantId: "unpriced" });
    expect(run.problems[1]).toMatchObject({ reason: "NO_IMAGE", variantId: "v0" });
  });
});
