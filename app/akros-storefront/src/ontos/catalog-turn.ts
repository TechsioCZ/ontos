import "server-only";
import { setTimeout as delay } from "node:timers/promises";
import { landingAnswered } from "./readiness";

// Reading the whole catalogue loads the owner process that also answers shoppers, so one process never runs two such
// walks at once. Route handlers and the instrumentation hook are separate bundles: the queue is process-wide.
const QUEUE = Symbol.for("ontos.akros-storefront.catalog-turn");
// SAFETY: this module alone initializes the process-wide QUEUE symbol with the declared type.
const store = globalThis as typeof globalThis & { [QUEUE]?: Promise<void> };

/** Runs `walk` after every walk that asked before it. Never call it inside another turn. */
export const inCatalogTurn = async <A>(walk: () => Promise<A>): Promise<A> => {
  const before = store[QUEUE];
  const done: PromiseWithResolvers<void> = Promise.withResolvers();
  store[QUEUE] = done.promise;
  await before;
  try {
    return await walk();
  } finally {
    done.resolve();
  }
};

/** A start that never fills the search memory must not leave the feeds empty: from this process age they are built. */
export const START_LIMIT_MS = 4 * 60_000;
const LOOK_EVERY_MS = 500;

/** Resolves once the warm-up has filled the search memory and a search was answered from it (instrumentation.ts). */
export const searchMemoryFilled = async (
  age: () => number = () => performance.now(),
): Promise<void> => {
  if (landingAnswered() || age() >= START_LIMIT_MS) {
    return;
  }
  await delay(LOOK_EVERY_MS, undefined, { ref: false });
  await searchMemoryFilled(age);
};
