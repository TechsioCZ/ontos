import "server-only";
import { createHash } from "node:crypto";
import { createGzip } from "node:zlib";
import type {
  EffectiveFeedSettings,
  FeedName,
} from "@app/merchandise-storefront-contracts/feed-settings";
import { Console, DateTime, Schema } from "effect";
import { storefrontRuntime } from "@/ontos/runtime";
import { walkCatalog } from "./catalog-walk";
import type { FeedMarket, FeedOffer, WalkTotals } from "./catalog-walk";
import type { FeedContext, FeedFormat } from "./feed-format";
import { exclusionOf, feedSelection } from "./feed-selection";
import type { FeedRunReport } from "./feed-selection";
import { google } from "./google";
import { heureka } from "./heureka";
import { zbozi } from "./zbozi";

/** The feeds of a market, by the file name they are published under (`/api/feeds/<locale>/<name>`). */
export const FEEDS = {
  "google.xml": google,
  "heureka.xml": heureka,
  "zbozi.xml": zbozi,
} as const satisfies Readonly<Record<FeedName, FeedFormat>>;
export const isFeedName = (name: string): name is FeedName => name in FEEDS;

const isError = Schema.is(Schema.instanceOf(Error));
/** What a log or a run says of a failure. */
export const messageOf = (cause: unknown) => (isError(cause) ? cause.message : "unknown failure");

/**
 * After a failed build the next one starts no sooner than this, twice as long after each further failure (the last good
 * feed is served meanwhile). Only a run staff asked for since, or items they excluded since, start one at once.
 */
const RETRY_AFTER_FAILURE_MS = 60_000;
const RETRY_LIMIT_MS = 15 * 60_000;
/** Six markets × origins of three feeds are kept, each gzip-compressed (about 0.7 MB per feed of 19,000 offers). */
const MAX_FEEDS = 18;
/** A feed being built flushes what it has at most this often, so a client streaming it never waits idle long. */
const FLUSH_EVERY_MS = 2000;

/** One feed document: gzip chunks while it is built, one buffer with an ETag when done. */
export class FeedBody {
  builtAt = 0;
  bytes: Buffer<ArrayBuffer> | undefined;
  etag: string | undefined;
  failedAt = 0;
  failure: unknown;
  readonly #chunks: Buffer<ArrayBuffer>[] = [];
  readonly #waiters = new Set<() => void>();

  get done() {
    return this.bytes !== undefined || this.failure !== undefined;
  }

  push(chunk: Buffer<ArrayBuffer>) {
    this.#chunks.push(chunk);
    this.#wake();
  }

  finish(now: number) {
    this.bytes = Buffer.concat(this.#chunks);
    this.#chunks.length = 0;
    this.etag = `"${createHash("sha256").update(this.bytes).digest("base64url").slice(0, 27)}"`;
    this.builtAt = now;
    this.#wake();
  }

  fail(cause: unknown, now: number) {
    this.failure = cause;
    this.failedAt = now;
    this.#chunks.length = 0;
    this.#wake();
  }

  /** The gzip bytes: those written so far, then the rest as they come; an error when the build fails. */
  stream(): ReadableStream<BufferSource> {
    let sentChunks = 0;
    let sentBytes = 0;
    let cancelled = false;
    let waiting: PromiseWithResolvers<void> | null = null;
    /** Enqueue what there is (true), or false when the reader has to wait for the build. */
    const step = (controller: ReadableStreamDefaultController<BufferSource>): boolean => {
      if (cancelled) {
        return true;
      }
      if (this.failure !== undefined) {
        controller.error(this.failure);
        return true;
      }
      if (this.bytes !== undefined) {
        // `finish` joined every chunk into `bytes`: send what this reader has not had yet.
        if (sentBytes < this.bytes.length) {
          controller.enqueue(this.bytes.subarray(sentBytes));
        }
        controller.close();
        return true;
      }
      const chunk = this.#chunks[sentChunks];
      if (chunk === undefined) {
        return false;
      }
      sentChunks += 1;
      sentBytes += chunk.length;
      controller.enqueue(chunk);
      return true;
    };
    const pull = async (controller: ReadableStreamDefaultController<BufferSource>) => {
      if (step(controller)) {
        return;
      }
      waiting = Promise.withResolvers();
      this.#waiters.add(waiting.resolve);
      await waiting.promise;
      waiting = null;
      await pull(controller);
    };
    return new ReadableStream<BufferSource>({
      cancel: () => {
        cancelled = true;
        waiting?.resolve();
      },
      pull,
    });
  }

  #wake() {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }
}

/** One feed of a market and what it is built with now. */
export interface FeedPlan {
  context: FeedContext;
  feed: FeedName;
  /** What of the saved settings could not be applied; the run tells staff. */
  notes?: readonly string[];
  settings: EffectiveFeedSettings;
}

/** One build of one feed. */
export interface FeedBuild {
  body: FeedBody;
  plan: FeedPlan;
  /** Settles when the build ended (never rejects). */
  settled: Promise<void>;
  /** No price or stock in the feed is older, and no settings are. */
  startedAt: number;
}

type Walk = typeof walkCatalog;
/** Starts a walk when the owner may be loaded with it. */
type Turn = <A>(walk: () => Promise<A>) => Promise<A>;
const atOnce: Turn = async (walk) => await walk();
type RecordRun = (feed: FeedName, run: FeedRunReport) => Promise<void>;

/** Writes one feed. What goes wrong here fails this feed alone. */
const feedWriter = ({ context, feed, notes = [], settings }: FeedPlan, now: () => number) => {
  const startedAt = now();
  const format = FEEDS[feed];
  const body = new FeedBody();
  const selection = feedSelection(settings);
  const gzip = createGzip();
  gzip.on("data", (chunk: Buffer<ArrayBuffer>) => {
    body.push(chunk);
  });
  let flushedAt = startedAt;
  const fail = (cause: unknown) => {
    if (!body.done) {
      gzip.destroy();
      body.fail(cause, now());
    }
  };
  const write = (text: () => string) => {
    if (body.done) {
      return;
    }
    try {
      const chunk = text();
      if (chunk !== "") {
        gzip.write(chunk);
      }
    } catch (error) {
      fail(error);
    }
  };
  write(() => format.head(context));
  const end = async () => {
    write(() => format.tail(context));
    if (body.done) {
      return;
    }
    const ended: PromiseWithResolvers<void> = Promise.withResolvers();
    gzip.once("end", ended.resolve);
    gzip.once("error", ended.reject);
    gzip.end();
    try {
      await ended.promise;
      body.finish(now());
    } catch (error) {
      fail(error);
    }
  };
  return {
    add: (offers: readonly FeedOffer[]) => {
      write(() =>
        offers
          .map((offer) => {
            const item = selection.select(offer);
            return item === undefined ? "" : format.item(item, context);
          })
          .join(""),
      );
      if (!body.done && now() - flushedAt >= FLUSH_EVERY_MS) {
        flushedAt = now();
        gzip.flush();
      }
    },
    body,
    end,
    fail,
    /** The run for staff. A failed one published nothing, so it counts nothing. Notes go with a good one too. */
    report: (totals: WalkTotals | undefined): FeedRunReport => {
      const failed = totals === undefined || body.failure !== undefined;
      const failure = [...(failed ? [messageOf(body.failure)] : []), ...notes].join("; ");
      const run = {
        ...(failure !== "" && { failure: failure.slice(0, 500).toWellFormed() }),
        finishedAt: new Date(Math.max(startedAt, now())).toISOString(),
        startedAt: new Date(startedAt).toISOString(),
      };
      return failed
        ? {
            ...run,
            counts: { excluded: 0, offers: 0, problems: 0, products: 0 },
            problems: [],
            result: "FAILED",
          }
        : {
            ...run,
            counts: { ...selection.counts, products: totals.products },
            problems: selection.problems(),
            result: "SUCCEEDED",
          };
    },
    startedAt,
  };
};

const recorded = async (feed: FeedName, run: FeedRunReport, record: RecordRun) => {
  try {
    await record(feed, run);
  } catch (error) {
    storefrontRuntime.runSync(
      Console.error("[AKROS] feed run not recorded", feed, messageOf(error)),
    );
  }
};

/** Walk the market once and write every planned feed of it at the same time, each by its own settings. */
export const buildFeeds = (
  market: FeedMarket,
  plans: readonly FeedPlan[],
  {
    now = Date.now,
    record,
    turn = atOnce,
    walk = walkCatalog,
  }: { now?: () => number; record: RecordRun; turn?: Turn; walk?: Walk },
): FeedBuild[] => {
  const writers = plans.map((plan) => ({ plan, writer: feedWriter(plan, now) }));
  const walked = (async (): Promise<WalkTotals | undefined> => {
    try {
      return await turn(
        async () =>
          await walk(market, (offers) => {
            for (const { writer } of writers) {
              writer.add(offers);
            }
          }),
      );
    } catch (error) {
      for (const { writer } of writers) {
        writer.fail(error);
      }
      return undefined;
    }
  })();
  return writers.map(({ plan, writer }) => {
    const settled = (async () => {
      const totals = await walked;
      await writer.end();
      const run = writer.report(totals);
      const log = run.result === "FAILED" ? Console.error : Console.log;
      storefrontRuntime.runSync(
        log(
          run.result === "FAILED" ? "[AKROS] feed build failed" : "[AKROS] feed built",
          plan.feed,
          `market=${market.marketId ?? "none"}`,
          `locale=${market.locale}`,
          `products=${run.counts.products}`,
          `items=${run.counts.offers}`,
          `problems=${run.counts.problems}`,
          `seconds=${((now() - writer.startedAt) / 1000).toFixed(1)}`,
          run.failure ?? "",
        ),
      );
      void recorded(plan.feed, run, record);
    })();
    return { body: writer.body, plan, settled, startedAt: writer.startedAt };
  });
};

interface Slot {
  building: FeedBuild | null;
  current: FeedBuild | null;
  /** Failed builds since the last good one. */
  failures: number;
  /** The last build that ended, good or failed. */
  last: FeedBuild | null;
}
// The feed route and the instrumentation hook are separate bundles of one process.
const FEEDS_KEPT = Symbol.for("ontos.akros-storefront.market-feeds");
// SAFETY: this module alone initializes the process-wide FEEDS_KEPT symbol with the declared type.
const store = globalThis as typeof globalThis & { [FEEDS_KEPT]?: Map<string, Slot> };
store[FEEDS_KEPT] ??= new Map();
const slots = store[FEEDS_KEPT];

/** One feed of one market with links to one origin. */
const keyOf = (market: FeedMarket, { context, feed }: FeedPlan) =>
  `${context.origin} ${market.locale} ${market.marketId ?? ""} ${market.currency} ${feed}`;

const slotOf = (key: string): Slot => {
  const slot = slots.get(key) ?? { building: null, current: null, failures: 0, last: null };
  slots.delete(key);
  slots.set(key, slot);
  for (const old of slots.keys()) {
    if (slots.size <= MAX_FEEDS) {
      break;
    }
    slots.delete(old);
  }
  return slot;
};

const restMs = (failures: number) =>
  Math.min(RETRY_LIMIT_MS, RETRY_AFTER_FAILURE_MS * 2 ** (failures - 1));

const intervalMs = ({ settings }: FeedPlan) => settings.refreshMinutes * 60_000;

/** The settings that change what is written, beside the origin. */
const contentOf = ({ settings: { categoryMapping, excludedItems } }: FeedPlan) =>
  JSON.stringify([categoryMapping, excludedItems]);

/** Whether a build left out everything the plan excludes now. */
const leavesOut = (built: FeedPlan, { settings }: FeedPlan) =>
  settings.excludedItems.every(exclusionOf(built.settings));

const isDue = ({ building, current, failures, last }: Slot, plan: FeedPlan, now: number) => {
  if (building !== null) {
    // Nobody may be served what was excluded since this build started: another one takes its place.
    return !leavesOut(building.plan, plan);
  }
  const { runRequestedAt } = plan.settings;
  if (
    last !== null &&
    runRequestedAt !== undefined &&
    DateTime.toEpochMillis(runRequestedAt) > last.startedAt
  ) {
    return true;
  }
  if (last !== null && failures > 0 && leavesOut(last.plan, plan)) {
    return now - last.body.failedAt >= restMs(failures);
  }
  return (
    current === null ||
    now - current.startedAt >= intervalMs(plan) ||
    contentOf(current.plan) !== contentOf(plan)
  );
};

const settle = async (slot: Slot, started: FeedBuild) => {
  await started.settled;
  if (slot.building !== started) {
    return;
  }
  slot.building = null;
  slot.last = started;
  if (started.body.failure === undefined) {
    slot.current = started;
    slot.failures = 0;
  } else {
    slot.failures += 1;
  }
};

/**
 * Starts one build for the feeds that are due: never built, older than their own interval, changed in their settings or
 * asked for by staff since their last run. The others stay as they are.
 */
export const refreshFeeds = (
  market: FeedMarket,
  plans: readonly FeedPlan[],
  build: (due: readonly FeedPlan[]) => readonly FeedBuild[],
  now: number = Date.now(),
): void => {
  const due = plans.filter((plan) => isDue(slotOf(keyOf(market, plan)), plan, now));
  if (due.length === 0) {
    return;
  }
  for (const started of build(due)) {
    const slot = slotOf(keyOf(market, started.plan));
    slot.building = started;
    void settle(slot, started);
  }
};

/**
 * The last good copy is served at once while a new one is built behind it. Without a usable copy the requests share one
 * streaming build. A failed build leaves the last good copy in place until it has missed a whole interval. A copy that
 * still has an item excluded since is not usable.
 */
export const servedFeed = (
  market: FeedMarket,
  plan: FeedPlan,
  now: number = Date.now(),
): FeedBody => {
  const { building, current } = slotOf(keyOf(market, plan));
  const kept = current !== null && now - current.startedAt < 2 * intervalMs(plan) ? current : null;
  const served = [kept, building].find((build) => build !== null && leavesOut(build.plan, plan));
  if (served === undefined || served === null) {
    throw new Error("The feed is not built yet; the last build failed");
  }
  return served.body;
};
