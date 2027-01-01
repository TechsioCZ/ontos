import "server-only";
import { setTimeout as delay } from "node:timers/promises";
import { searchAnswered } from "./readiness";
import { inCatalogWork, measureCatalogWork, recordCatalogWork } from "./shopper-requests";

// Reading the whole catalogue loads the owner process that also answers shoppers, so one process never reads two of its
// pages at once. Turns are taken page by page: a walk of the feeds is ten pages long, and an edited product must not wait
// for all of them. Route handlers and the instrumentation hook are separate bundles: the queue is process-wide.
interface Queue {
  busy: boolean;
  /** Pages of the feeds and the sitemap: only a crawler waits for them. */
  readonly crawler: PromiseWithResolvers<null>[];
  /** Pages of the header's search memory. */
  readonly search: PromiseWithResolvers<null>[];
}
const QUEUE = Symbol.for("ontos.akros-storefront.catalog-turn");
// SAFETY: this module alone initializes the process-wide QUEUE symbol with the declared type.
const store = globalThis as typeof globalThis & { [QUEUE]?: Queue };
store[QUEUE] ??= { busy: false, crawler: [], search: [] };
const queue = store[QUEUE];

/** Reads one page once no other one is being read; the search goes before every waiting crawler page. Never nest it. */
export const inCatalogTurn = async <A>(
  reader: "crawler" | "search",
  page: () => Promise<A>,
): Promise<A> => {
  const askedAt = performance.now();
  if (queue.busy) {
    const turn: PromiseWithResolvers<null> = Promise.withResolvers();
    queue[reader].push(turn);
    await turn.promise;
  }
  queue.busy = true;
  recordCatalogWork({ ms: performance.now() - askedAt, phase: "turn", reason: reader });
  try {
    return await measureCatalogWork(
      () => ({ phase: "page", reason: reader }),
      async () => await inCatalogWork({ origin: "detached", reason: reader }, page),
    );
  } finally {
    const next = queue.search.shift() ?? queue.crawler.shift();
    if (next === undefined) {
      queue.busy = false;
    } else {
      // The turn passes straight on: `busy` stays set, so no newcomer can take it in between.
      next.resolve(null);
    }
  }
};

/** A start that never fills the search memory must not leave the feeds empty: from this process age they are built. */
export const START_LIMIT_MS = 4 * 60_000;
const LOOK_EVERY_MS = 500;

/** Resolves once the warm-up has filled the search memory and a search was answered from it (instrumentation.ts). */
export const searchMemoryFilled = async (
  age: () => number = () => performance.now(),
): Promise<void> => {
  if (searchAnswered() || age() >= START_LIMIT_MS) {
    return;
  }
  await delay(LOOK_EVERY_MS, undefined, { ref: false });
  await searchMemoryFilled(age);
};
