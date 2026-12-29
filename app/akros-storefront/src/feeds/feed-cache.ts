import "server-only";
import { createHash } from "node:crypto";
import { createGzip } from "node:zlib";
import type { Gzip } from "node:zlib";
import { Console, Schema } from "effect";
import { storefrontRuntime } from "@/ontos/runtime";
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

/** A built market feed is served for this long; after it the next request refreshes it before checking its ETag. */
export const FEED_TTL_MS = 60 * 60_000;
/** After a failed build, the next one starts no sooner than this (the last good feed is served meanwhile). */
const RETRY_AFTER_FAILURE_MS = 60_000;
/** Markets × origins kept: each holds every feed gzip-compressed (about 1–2 MB per feed of 19,000 offers). */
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

/** Walk the market once and write every feed of it at the same time. */
export const buildMarketFeeds = (
  market: FeedMarket,
  context: FeedContext,
  walk: Walk = walkCatalog,
  now: () => number = Date.now,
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
  let flushedAt = now();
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
    const startedAt = now();
    try {
      writeAll(gzips, (name) => FEEDS[name].head(context));
      const totals = await walk(market, emit);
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
          `seconds=${((now() - startedAt) / 1000).toFixed(1)}`,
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
  return { bodies, settled };
};

interface Slot {
  building: MarketFeeds | null;
  current: MarketFeeds | null;
  failedAt: number | null;
}
const slots = new Map<string, Slot>();

/** Every feed of a market is built and fails together: one body speaks for all. */
const builtAt = (feeds: MarketFeeds) => feeds.bodies["heureka.xml"].builtAt;
const failed = (feeds: MarketFeeds) => feeds.bodies["heureka.xml"].failure !== undefined;

const settle = async (slot: Slot, started: MarketFeeds) => {
  await started.settled;
  if (slot.building !== started) {
    return;
  }
  slot.building = null;
  if (failed(started)) {
    slot.failedAt = started.bodies["heureka.xml"].failedAt;
  } else {
    slot.current = started;
    slot.failedAt = null;
  }
};

/**
 * Cold requests share one streaming build. Once the cached copy expires, compare conditional requests
 * against the refreshed feed, not yesterday's ETag. A failed refresh leaves the last good copy in place.
 */
export const marketFeeds = async (
  key: string,
  build: () => MarketFeeds,
  now: number = Date.now(),
): Promise<MarketFeeds> => {
  const slot = slots.get(key) ?? { building: null, current: null, failedAt: null };
  slots.delete(key);
  slots.set(key, slot);
  for (const old of slots.keys()) {
    if (slots.size <= MAX_MARKETS) {
      break;
    }
    slots.delete(old);
  }
  const { current } = slot;
  const stale = current === null || now - builtAt(current) >= FEED_TTL_MS;
  // After a failed walk no new walk starts for a while, with or without a last good copy to serve.
  const resting = slot.failedAt !== null && now - slot.failedAt < RETRY_AFTER_FAILURE_MS;
  if (stale && slot.building === null && !resting) {
    const started = build();
    slot.building = started;
    void settle(slot, started);
  }
  if (current !== null && slot.building !== null) {
    await slot.building.settled;
  }
  const served = slot.current ?? slot.building;
  if (served === null) {
    throw new Error("The feed is not built yet; the last build failed");
  }
  return served;
};
