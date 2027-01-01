import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { channel, subscribe } from "node:diagnostics_channel";
import type { ChannelListener } from "node:diagnostics_channel";
import { IncomingMessage, ServerResponse } from "node:http";
import { stdout } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";

// The warm-up reads what only the next shopper or a crawler needs. A shopper who waits for a page now goes first: every
// background read runs in the same owner process that also answers the page.

/** The warm-up's own requests, which never count as a shopper. */
export const WARM_UP_AGENT = "ontos-akros-storefront-warmup";
/** Where this server answers itself. */
export const internalOrigin = () => `http://127.0.0.1:${process.env.PORT ?? "3000"}`;
const WARM_UP_HEADER = "x-ontos-warm-up";
// The instrumentation hook and the pages are separate bundles of one process: they find the same mark here. It is made
// anew by every process and only ever sent to this server, so no visitor can know it.
const MARK = Symbol.for("ontos.akros-storefront.warm-up-mark");
// SAFETY: this module alone initializes the process-wide MARK symbol with the declared type.
const store = globalThis as typeof globalThis & { [MARK]?: string };
store[MARK] ??= randomUUID();
const mark = store[MARK];

/** What the warm-up sends with each of its visits. */
export const warmUpHeaders = () => ({ "user-agent": WARM_UP_AGENT, [WARM_UP_HEADER]: mark });

/** A visit of this process's own warm-up. Anyone can send its name or its address, so neither is enough. */
export const isWarmUpVisit = (headers: Pick<Headers, "get">) =>
  headers.get(WARM_UP_HEADER) === mark &&
  headers.get("user-agent") === WARM_UP_AGENT &&
  headers.get("host") === new URL(internalOrigin()).host;

const LOOK_EVERY_MS = 100;
/** A busy shop still gets its feeds and its next pages: a step waits at most this long. */
const LONGEST_WAIT_MS = 5000;

/** What Node publishes when a request arrives, as far as this file reads it. */
const isRequestStart = Schema.is(
  Schema.Struct({
    request: Schema.instanceOf(IncomingMessage),
    response: Schema.instanceOf(ServerResponse),
  }),
);
/** This module as the instrumentation hook takes it: loaded in the Node runtime only. */
export interface ShopperRequests {
  readonly behindShoppers: () => Promise<void>;
  readonly followShoppers: () => void;
  readonly internalOrigin: () => string;
  readonly warmUpHeaders: () => Readonly<Record<string, string>>;
}
const waiting = new Set<ServerResponse>();

/** Operator-supplied UTC epoch milliseconds. A stale setting never reopens a diagnostic window on restart. */
export const timingWindowMs = () => {
  const left = Number(process.env.AKROS_TIMING_UNTIL_MS) - Date.now();
  return Number.isSafeInteger(left) && left > 0 && left <= 60 * 60_000 ? left : 0;
};

/**
 * One piece of public catalogue work, in closed words and numbers only: never a key, query, address or id. `phase` says
 * what was measured, `reason` why it ran or how a visit was answered:
 * - `visit`: a reader of a shared answer. `hit` fresh, `joined` a read already under way, `stale` past its time while one
 *   refresh runs, `replaced` the answer of the older revision, `miss` its own new read.
 * - `fill`: the detached read behind such answers. `miss` nothing was kept, `revision` a visit at a newer revision,
 *   `expired` too old to show, `refresh` behind a stale answer, `renewal` behind a revision change. Its origin is the visit
 *   that began it; that visit does not own it, and others may wait for it too.
 * - `turn`: the wait for a background turn; `page`: one page read in a catalogue turn.
 * - `pass`: one renewal pass, `items` entries `selected` or left `over-limit`; `folded` announcements start none.
 * - `read`: one owner call with its decoding; `project`: the synchronous projection of `items` rows after it.
 * - `revision`: what a head lookup found; `items` is how far the revision moved.
 */
const CatalogWorkSchema = Schema.Struct({
  items: Schema.Finite,
  ms: Schema.Finite,
  /** `detached`: no request of its own, such as a poll, a renewal, a walk or a prerender. */
  origin: Schema.Literals(["detached", "visitor", "warmup"]),
  outcome: Schema.Literals(["aborted", "failed", "ok"]),
  phase: Schema.Literals(["fill", "page", "pass", "project", "read", "revision", "turn", "visit"]),
  projection: Schema.Literals(["card", "category", "full", "head", "other", "tree"]),
  reason: Schema.Literals([
    "advanced",
    "changed",
    "crawler",
    "direct",
    "expired",
    "folded",
    "hit",
    "joined",
    "lookup",
    "miss",
    "over-limit",
    "refresh",
    "renewal",
    "replaced",
    "revision",
    "search",
    "selected",
    "stale",
    "unchanged",
  ]),
  /** Products asked for by one owner call. */
  size: Schema.Literals(["1", "2-24", "25-100", "none", "over-100"]),
});
type CatalogWork = typeof CatalogWorkSchema.Type;
export type CatalogProjection = CatalogWork["projection"];
export type CatalogWorkOrigin = CatalogWork["origin"];
export type CatalogWorkReason = CatalogWork["reason"];
type CatalogWorkRecord = Partial<CatalogWork> & Pick<CatalogWork, "phase" | "reason">;
const isCatalogWork = Schema.is(CatalogWorkSchema);

// Pages, route handlers and the instrumentation hook are separate bundles: Node's named channel joins them.
const CATALOG_WORK = "ontos.akros-storefront.catalog-work";
const catalogWorkChannel = channel(CATALOG_WORK);

export const recordCatalogWork = (work: CatalogWorkRecord) => {
  if (catalogWorkChannel.hasSubscribers) {
    catalogWorkChannel.publish({
      items: 0,
      ms: 0,
      origin: "detached",
      outcome: "ok",
      projection: "other",
      size: "none",
      ...work,
    } satisfies CatalogWork);
  }
};

/** Records how long `run` took and how it ended; its answer and its failure pass through untouched. */
export const measureCatalogWork = async <A>(
  describe: () => CatalogWorkRecord,
  run: () => Promise<A>,
  signal?: AbortSignal,
): Promise<A> => {
  if (!catalogWorkChannel.hasSubscribers) {
    return await run();
  }
  const startedAt = performance.now();
  let outcome: CatalogWork["outcome"] = "failed";
  try {
    const answer = await run();
    outcome = "ok";
    return answer;
  } catch (error) {
    if (signal?.aborted === true) {
      outcome = "aborted";
    }
    throw error;
  } finally {
    recordCatalogWork({ ...describe(), ms: performance.now() - startedAt, outcome });
  }
};

/** Why the owner calls inside it run. It names no request, so detached work stays detached. */
type CatalogWorkCause = Pick<CatalogWork, "origin" | "reason">;
const cause = new AsyncLocalStorage<CatalogWorkCause>();
export const inCatalogWork = <A>(why: CatalogWorkCause, work: () => A): A =>
  catalogWorkChannel.hasSubscribers ? cause.run(why, work) : work();
export const catalogWorkCause = (): CatalogWorkCause | undefined => cause.getStore();

interface CatalogWorkTotal extends Omit<CatalogWork, "items" | "ms"> {
  count: number;
  items: number;
  maxMs: number;
  totalMs: number;
}
export interface CatalogWorkWindow {
  event: "storefront.catalog.window";
  startedAt: number;
  windowMs: number;
  work: CatalogWorkTotal[];
}
const CATALOG_WINDOW_MS = 10_000;

/** Sums the catalogue work of this process into one line per window, like `observeShellConnections`. */
export const observeCatalogWork = (
  emit: (window: CatalogWorkWindow) => void = (window) => {
    stdout.write(`${JSON.stringify(window)}\n`);
  },
) => {
  // The words of the schema are the only keys, so their number is bounded.
  const totals = new Map<string, CatalogWorkTotal>();
  let since = performance.now();
  const receive: ChannelListener = (message) => {
    if (!isCatalogWork(message)) {
      return;
    }
    const { items, ms, origin, outcome, phase, projection, reason, size } = message;
    const key = [phase, reason, origin, projection, size, outcome].join("|");
    const total = totals.get(key) ?? {
      count: 0,
      items: 0,
      maxMs: 0,
      origin,
      outcome,
      phase,
      projection,
      reason,
      size,
      totalMs: 0,
    };
    total.count += 1;
    total.items += items;
    total.maxMs = Math.max(total.maxMs, ms);
    total.totalMs += ms;
    totals.set(key, total);
  };
  const flush = () => {
    const now = performance.now();
    if (totals.size > 0) {
      const work = [...totals.values()].map((total) => ({
        ...total,
        maxMs: Math.round(total.maxMs),
        totalMs: Math.round(total.totalMs),
      }));
      totals.clear();
      try {
        emit({
          event: "storefront.catalog.window",
          startedAt: Math.round(performance.timeOrigin + since),
          windowMs: Math.round(now - since),
          work,
        });
      } catch {
        /* Diagnostics must not interrupt the shop. */
      }
    }
    since = now;
  };
  catalogWorkChannel.subscribe(receive);
  const interval = setInterval(flush, CATALOG_WINDOW_MS);
  interval.unref?.();
  return () => {
    clearInterval(interval);
    catalogWorkChannel.unsubscribe(receive);
    flush();
  };
};

/** Follows the requests this server answers. Call it once per process. */
export const followShoppers = () => {
  subscribe("http.server.request.start", (message) => {
    if (!isRequestStart(message)) {
      return;
    }
    const { request, response } = message;
    if (request.headers["user-agent"] === WARM_UP_AGENT) {
      return;
    }
    waiting.add(response);
    response.once("close", () => {
      waiting.delete(response);
    });
  });
};

/** Resolves at the first moment when no shopper waits for an answer, and always within the limit. */
export const behindShoppers = async (left = LONGEST_WAIT_MS): Promise<void> => {
  if (waiting.size === 0 || left <= 0) {
    return;
  }
  await delay(LOOK_EVERY_MS, undefined, { ref: false });
  await behindShoppers(left - LOOK_EVERY_MS);
};
