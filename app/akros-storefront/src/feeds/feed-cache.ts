import "server-only";
import { createHash } from "node:crypto";
import { createGzip } from "node:zlib";
import type { Gzip } from "node:zlib";
import { Console, Schema } from "effect";
import { storefrontRuntime } from "@/ontos/runtime";
import { MAX_STALE_MS } from "@/ontos/shared-read";
import { walkCatalog } from "./catalog-walk";
import type { FeedItem, FeedMarket } from "./catalog-walk";
import type { FeedContext, FeedFormat } from "./feed-format";
import { google } from "./google";
import { heureka } from "./heureka";
import { zbozi } from "./zbozi";

/** The feeds of a market, by the file name they are published under (`/api/feeds/<locale>/<name>`). */
export const FEEDS = {
  "google.xml": google,
  "heureka.xml": heureka,
  "zbozi.xml": zbozi,
} as const satisfies Readonly<Record<string, FeedFormat>>;
export type FeedName = keyof typeof FEEDS;
const FEED_NAMES = Object.keys(FEEDS).filter((name): name is FeedName => name in FEEDS);
export const isFeedName = (name: string): name is FeedName => name in FEEDS;

const isError = Schema.is(Schema.instanceOf(Error));

/**
 * From this age a built feed is read again in the background, by the warm-up every four minutes (instrumentation.ts) or
 * by a request; meanwhile it is served up to MAX_STALE_MS, as every public catalogue answer. Not by the catalogue's
 * revision: market offers and VAT rates change prices without moving it, and an import moves it every second.
 */
export const FEED_TTL_MS = 3 * 60_000;
/**
 * After a failed build the next one starts no sooner than this, twice as long after each further failure (the last good
 * feed is served meanwhile).
 */
const RETRY_AFTER_FAILURE_MS = 60_000;
const RETRY_LIMIT_MS = 15 * 60_000;
/** Markets × origins kept: each holds every feed gzip-compressed (about 0.7 MB per feed of 19,000 offers). */
const MAX_MARKETS = 6;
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

/** Every feed of one market and origin, built from one catalogue walk. */
export interface MarketFeeds {
  bodies: Readonly<Record<FeedName, FeedBody>>;
  /** When the walk started: no price or stock in the feeds is older. */
  readonly readAt: number;
  /** Settles when the walk ended (never rejects). */
  settled: Promise<void>;
}

const writeAll = (
  gzips: readonly (readonly [FeedName, Gzip])[],
  text: (name: FeedName) => string,
) => {
  for (const [name, gzip] of gzips) {
    const chunk = text(name);
    if (chunk !== "") {
      gzip.write(chunk);
    }
  }
};

const ended = async (gzip: Gzip) => {
  const end: PromiseWithResolvers<void> = Promise.withResolvers();
  gzip.once("end", end.resolve);
  gzip.once("error", end.reject);
  gzip.end();
  await end.promise;
};

type Walk = typeof walkCatalog;
/** Starts a walk when the owner may be loaded with it. */
type Turn = <A>(walk: () => Promise<A>) => Promise<A>;
const atOnce: Turn = async (walk) => await walk();

/** Walk the market once and write every feed of it at the same time. */
export const buildMarketFeeds = (
  market: FeedMarket,
  context: FeedContext,
  walk: Walk = walkCatalog,
  now: () => number = Date.now,
  turn: Turn = atOnce,
): MarketFeeds => {
  const bodies = {
    "google.xml": new FeedBody(),
    "heureka.xml": new FeedBody(),
    "zbozi.xml": new FeedBody(),
  } satisfies Record<FeedName, FeedBody>;
  const gzips = FEED_NAMES.map((name) => {
    const gzip = createGzip();
    gzip.on("data", (chunk: Buffer<ArrayBuffer>) => {
      bodies[name].push(chunk);
    });
    return [name, gzip] as const;
  });
  let readAt = now();
  let flushedAt = readAt;
  const emit = (items: FeedItem[]) => {
    writeAll(gzips, (name) => items.map((item) => FEEDS[name].item(item, context)).join(""));
    if (now() - flushedAt >= FLUSH_EVERY_MS) {
      flushedAt = now();
      for (const [, gzip] of gzips) {
        gzip.flush();
      }
    }
  };
  const settled = (async () => {
    try {
      writeAll(gzips, (name) => FEEDS[name].head(context));
      const totals = await turn(async () => {
        readAt = now();
        return await walk(market, emit);
      });
      writeAll(gzips, (name) => FEEDS[name].tail(context));
      await Promise.all(gzips.map(async ([, gzip]) => await ended(gzip)));
      for (const name of FEED_NAMES) {
        bodies[name].finish(now());
      }
      storefrontRuntime.runSync(
        Console.log(
          "[AKROS] feed built",
          `market=${market.marketId ?? "none"}`,
          `locale=${context.locale}`,
          `products=${totals.products}`,
          `variants=${totals.variants}`,
          `items=${totals.items}`,
          `seconds=${((now() - readAt) / 1000).toFixed(1)}`,
        ),
      );
    } catch (error) {
      for (const [name, gzip] of gzips) {
        gzip.destroy();
        bodies[name].fail(error, now());
      }
      storefrontRuntime.runSync(
        Console.error(
          "[AKROS] feed build failed",
          context.locale,
          isError(error) ? error.message : "unknown failure",
        ),
      );
    }
  })();
  return {
    bodies,
    get readAt() {
      return readAt;
    },
    settled,
  };
};

interface Slot {
  building: MarketFeeds | null;
  current: MarketFeeds | null;
  failedAt: number | null;
  /** Failed builds since the last good one. */
  failures: number;
}
// The feed route and the instrumentation hook are separate bundles of one process.
const FEEDS_KEPT = Symbol.for("ontos.akros-storefront.market-feeds");
// SAFETY: this module alone initializes the process-wide FEEDS_KEPT symbol with the declared type.
const store = globalThis as typeof globalThis & { [FEEDS_KEPT]?: Map<string, Slot> };
store[FEEDS_KEPT] ??= new Map();
const slots = store[FEEDS_KEPT];

/** Every feed of a market is built and fails together: one body speaks for all. */
const failed = (feeds: MarketFeeds) => feeds.bodies["heureka.xml"].failure !== undefined;

const restMs = (failures: number) =>
  Math.min(RETRY_LIMIT_MS, RETRY_AFTER_FAILURE_MS * 2 ** (failures - 1));

const settle = async (slot: Slot, started: MarketFeeds) => {
  await started.settled;
  if (slot.building !== started) {
    return;
  }
  slot.building = null;
  if (failed(started)) {
    slot.failedAt = started.bodies["heureka.xml"].failedAt;
    slot.failures += 1;
  } else {
    slot.current = started;
    slot.failedAt = null;
    slot.failures = 0;
  }
};

/**
 * The last good copy is served at once while a new one is built behind it. Without a usable copy the requests share one
 * streaming build. A failed build leaves the last good copy in place until it is too old to be true.
 */
export const marketFeeds = (
  key: string,
  build: () => MarketFeeds,
  now: number = Date.now(),
): MarketFeeds => {
  const slot = slots.get(key) ?? { building: null, current: null, failedAt: null, failures: 0 };
  slots.delete(key);
  slots.set(key, slot);
  for (const old of slots.keys()) {
    if (slots.size <= MAX_MARKETS) {
      break;
    }
    slots.delete(old);
  }
  const { current } = slot;
  const age = current === null ? Infinity : now - current.readAt;
  // After a failed walk no new walk starts for a while, with or without a last good copy to serve.
  const resting = slot.failedAt !== null && now - slot.failedAt < restMs(slot.failures);
  if (age >= FEED_TTL_MS && slot.building === null && !resting) {
    const started = build();
    slot.building = started;
    void settle(slot, started);
  }
  const served = age < MAX_STALE_MS ? current : slot.building;
  if (served === null) {
    throw new Error("The feed is not built yet; the last build failed");
  }
  return served;
};
