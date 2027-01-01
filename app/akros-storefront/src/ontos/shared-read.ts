import "server-only";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { requestChannel, inChannel, isDetached } from "./channel";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { storefrontRuntime } from "./runtime";
import {
  inCatalogWork,
  isWarmUpVisit,
  measureCatalogWork,
  recordCatalogWork,
} from "./shopper-requests";
import type { CatalogProjection, CatalogWorkOrigin, CatalogWorkReason } from "./shopper-requests";

// Values remain in their typed namespace. This process-wide index owns only eviction and renewal controls.
interface Control {
  evict: () => void;
  generation: number | undefined;
  hitAt: number;
  renew: (generation: number) => Promise<void>;
  /** False for one-off answers (a typed search): only the next visit reads them again. */
  renewable: boolean;
}
interface Answer<A> {
  at: number;
  value: Promise<A>;
}
interface Entry<A> extends Answer<A> {
  control: Control;
  done: boolean;
  refreshing: boolean;
  /** The settled answer of the generation this entry's first read replaces, for readers with `waitMs`. */
  replaced?: Answer<A>;
  /** Its read has not begun: it waits for the one before it to end, and will then speak for every change until then. */
  waiting?: true;
}
type Turns = PromiseWithResolvers<null>[];
/** Background reads that wait for their turn. */
interface RefreshQueue {
  busy: boolean;
  /** Answers of a catalogue that has changed since: they go before every waiting `stale` one. */
  readonly changed: Turns;
  /** Answers that are only past their time. */
  readonly stale: Turns;
}
const refreshQueue = (): RefreshQueue => ({ busy: false, changed: [], stale: [] });
// Route handlers and RSC are separate bundles. Keep their public eviction budget and renewal queue together.
const INDEX = Symbol.for("ontos.akros-storefront.shared-index");
interface Index {
  controls: Set<Control>;
  /** Ends the pause after a renewal pass; held only while the pause lasts. */
  pause?: ReturnType<typeof setTimeout>;
  refreshing: RefreshQueue;
  renewing: number | null;
  renewNext: number | null;
  /** Every read that has not ended, also those whose caller has its answer already. */
  running: Set<Promise<unknown>>;
}
// SAFETY: this module alone initializes the process-wide INDEX symbol with the declared type.
const store = globalThis as typeof globalThis & { [INDEX]?: Index };
store[INDEX] ??= {
  controls: new Set<Control>(),
  refreshing: refreshQueue(),
  renewing: null,
  renewNext: null,
  running: new Set(),
};
const index = store[INDEX];
const { controls } = index;
// Full product records are large and the heap is about 281 MB: bound all namespaces together.
const MAX_ENTRIES = 200;
export const MAX_STALE_MS = 10 * 60_000;

/** Tests: forget every shared read, including values retained by typed namespaces. */
export const clearSharedReads = () => {
  for (const control of controls) {
    control.evict();
  }
  controls.clear();
  clearTimeout(index.pause);
  delete index.pause;
  index.refreshing = refreshQueue();
  index.renewing = null;
  index.renewNext = null;
  index.running.clear();
};

/** Counts `read` among the reads `sharedReadsSettled` waits for. */
export const followed = async <A>(read: Promise<A>): Promise<A> => {
  index.running.add(read);
  try {
    return await read;
  } finally {
    index.running.delete(read);
  }
};

/** Ends once every read that runs or waits now has ended, also one that goes on behind a page already answered. */
export const sharedReadsSettled = async (): Promise<void> => {
  await Promise.allSettled(index.running);
};

/**
 * Nobody waits for a background read, and the owner process that answers it also answers shoppers: one at a time in this
 * process. A visitor who needs an answer now reads it without a turn. Never nest it.
 */
const inRefreshTurn = async (
  lane: "changed" | "stale",
  work: () => Promise<void>,
): Promise<void> => {
  const askedAt = performance.now();
  const queue = index.refreshing;
  if (queue.busy) {
    const turn: PromiseWithResolvers<null> = Promise.withResolvers();
    queue[lane].push(turn);
    await turn.promise;
  }
  queue.busy = true;
  recordCatalogWork({ ms: performance.now() - askedAt, phase: "turn", reason: lane });
  try {
    await work();
  } finally {
    const next = queue.changed.shift() ?? queue.stale.shift();
    if (next === undefined) {
      queue.busy = false;
    } else {
      // The turn passes straight on: `busy` stays set, so no newcomer can take it in between.
      next.resolve(null);
    }
  }
};

const detached = async <A>(load: (operation: Operation) => Promise<A>): Promise<A> => {
  const operation = storefrontRuntime.runSync(createOperation());
  try {
    return await load(operation);
  } finally {
    operation.dispose();
  }
};

/** The caller stops waiting when its own operation ends; the shared read itself goes on for other waiters. */
export const joined = async <A>(value: Promise<A>, caller: Operation | undefined): Promise<A> => {
  if (caller === undefined) {
    return await value;
  }
  const stopped = Promise.withResolvers<never>();
  const stop = () => {
    try {
      caller.check();
    } catch (error) {
      stopped.reject(error);
    }
  };
  if (caller.signal.aborted) {
    stop();
    // Cancellation wins even against a settled read, but its eventual rejection is still observed.
    return await Promise.race([stopped.promise, value]);
  }
  caller.signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([value, stopped.promise]);
  } finally {
    caller.signal.removeEventListener("abort", stop);
  }
};

/** Who this work runs for. Next's request store is read instead of `headers()`, which would make a static page dynamic. */
export const catalogWorkOrigin = (): CatalogWorkOrigin => {
  const unit = workUnitAsyncStorage.getStore();
  if (isDetached() || unit?.type !== "request") {
    return "detached";
  }
  return isWarmUpVisit(unit.headers) ? "warmup" : "visitor";
};

/** One reader of a shared answer, for the measurements alone: nothing here decides what it gets. */
interface Visit {
  readonly origin: CatalogWorkOrigin;
  readonly projection: CatalogProjection;
  reason: CatalogWorkReason;
}
/** The detached read behind shared answers, measured with the reason it began. */
const measuredFill =
  <A>(
    { origin, projection }: Visit,
    reason: CatalogWorkReason,
    load: (operation: Operation) => Promise<A>,
  ) =>
  async (operation: Operation): Promise<A> =>
    await measureCatalogWork(
      () => ({ origin, phase: "fill", projection, reason }),
      async () => await inCatalogWork({ origin, reason }, async () => await load(operation)),
      operation.signal,
    );

const RENEW_LIMIT = 24;
/** Every order and import row advances the revision: passes start at least this far apart, the first one at once. */
export const RENEW_EVERY_MS = 10_000;

/**
 * Renew at most 24 recently visited entries, newest first and each in its turn. Announcements during a pass fold into
 * one more pass for the newest generation, so stock-write bursts do not start a pass for every intermediate revision.
 * So do announcements within RENEW_EVERY_MS of its start; a visit in that time reads its own entry itself.
 */
export const renewSharedReads = (generation: number) => {
  if (index.renewing !== null) {
    recordCatalogWork({ phase: "pass", reason: "folded" });
    if (generation > index.renewing && (index.renewNext === null || generation > index.renewNext)) {
      index.renewNext = generation;
    }
    return;
  }
  index.renewing = generation;
  const now = Date.now();
  const startedAt = performance.now();
  const eligible = [...controls]
    .filter(
      (control) =>
        control.renewable &&
        control.generation !== undefined &&
        control.generation < generation &&
        now - control.hitAt < MAX_STALE_MS,
    )
    .toSorted((left, right) => right.hitAt - left.hitAt);
  const due = eligible.slice(0, RENEW_LIMIT);
  const selected = due.length;
  // One waits at a time: between two of them a stale answer has its turn, so a long import cannot let texts run out.
  const renewInTurn = async (): Promise<void> => {
    const control = due.shift();
    if (control !== undefined) {
      // Only a read that has not started yet can cover changes announced while waiting for its turn.
      await inRefreshTurn(
        "changed",
        async () => await control.renew(index.renewNext ?? generation),
      );
      await renewInTurn();
    }
  };
  const rest = () => {
    delete index.pause;
    index.renewing = null;
    const next = index.renewNext;
    index.renewNext = null;
    if (next !== null && next > generation) {
      renewSharedReads(next);
    }
  };
  const run = async () => {
    try {
      await renewInTurn();
    } finally {
      recordCatalogWork({
        items: selected,
        ms: performance.now() - startedAt,
        phase: "pass",
        reason: "selected",
      });
      if (eligible.length > selected) {
        recordCatalogWork({
          items: eligible.length - selected,
          phase: "pass",
          reason: "over-limit",
        });
      }
      // A test may have cleared the index meanwhile: then this pass no longer owns the queue.
      if (index.renewing === generation) {
        index.pause = setTimeout(rest, Math.max(0, RENEW_EVERY_MS - (Date.now() - now)));
        index.pause.unref?.();
      }
    }
  };
  void run();
};

/** The entry's read, or after `waitMs` (or when it fails) the answer of the generation it replaces. */
const within = async <A>(entry: Entry<A>, waitMs: number | undefined, visit: Visit): Promise<A> => {
  const { replaced } = entry;
  if (
    entry.done ||
    waitMs === undefined ||
    replaced === undefined ||
    Date.now() - replaced.at >= MAX_STALE_MS
  ) {
    return await entry.value;
  }
  const timeout = Promise.withResolvers<A>();
  const valid = () => Date.now() - replaced.at < MAX_STALE_MS;
  const timer = setTimeout(() => {
    if (valid()) {
      visit.reason = "replaced";
      timeout.resolve(replaced.value);
    }
  }, waitMs);
  const answer = async () => {
    try {
      return await entry.value;
    } catch (error) {
      if (!valid()) {
        throw error;
      }
      visit.reason = "replaced";
      return await replaced.value;
    }
  };
  try {
    return await Promise.race([answer(), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
};

interface ReadOptions {
  caller?: Operation;
  generation?: number;
  /** The load reads many pages and takes a turn for each itself (catalog-turn.ts): it must not hold up every refresh. */
  ownTurns?: boolean;
  /** What is read, for the measurements alone. */
  projection?: CatalogProjection;
  /** Read again in the background at a new generation (default); see `Control.renewable`. */
  renewable?: boolean;
  stale?: boolean;
  waitMs?: number;
}

/** The answer a new read replaces: the entry's own, or while that is not here yet the one it replaces itself. */
const settledOf = <A>(entry: Entry<A> | undefined): Answer<A> | undefined =>
  entry?.done === true ? { at: entry.at, value: entry.value } : entry?.replaced;

/** The entry is of this generation or a newer one: a slow head check must not roll a key back after an invalidation. */
const ofGeneration = <A>(
  found: Entry<A> | undefined,
  generation: number | undefined,
): Entry<A> | undefined => {
  const cached = found?.control.generation;
  return cached === generation ||
    (cached !== undefined && generation !== undefined && cached > generation)
    ? found
    : undefined;
};

/** A read that has not begun will see every change until it does: it takes over the newer generation. */
const speaksForNewer = <A>(entry: Entry<A>, generation: number | undefined): boolean => {
  const { control, waiting } = entry;
  if (
    waiting !== true ||
    generation === undefined ||
    control.generation === undefined ||
    control.generation >= generation
  ) {
    return false;
  }
  control.generation = generation;
  return true;
};

/**
 * The running read a new one of the same page has to follow. Changes come faster than a busy owner answers, and reads
 * of one page side by side only make each other slower. None when the reader has nothing to show until then.
 */
const readBefore = <A>(
  found: Entry<A> | undefined,
  waitMs: number | undefined,
  renewal: boolean,
): Entry<A> | undefined => {
  if (found?.done !== false || (!renewal && waitMs === undefined)) {
    return undefined;
  }
  const kept = settledOf(found);
  return kept !== undefined && Date.now() - kept.at < MAX_STALE_MS ? found : undefined;
};

/** Reads once `before` has ended; until then its answer, when it has one, is the newest there is to show. */
const readAfter = async <A>(
  before: Entry<A>,
  entry: Entry<A>,
  load: (operation: Operation) => Promise<A>,
): Promise<A> => {
  const [ended] = await Promise.allSettled([before.value]);
  if (ended.status === "fulfilled") {
    entry.replaced = { at: before.at, value: before.value };
  }
  delete entry.waiting;
  entry.at = Date.now();
  return await detached(load);
};

/**
 * A namespace has one result type, so equal string keys cannot mix product pages, trees, and market offers.
 * `ttlMs` fresh; `stale` keeps a settled answer while one refresh runs. Across generations, only a reader with
 * `waitMs` may receive the replaced answer while its generation is loading, and never an answer ten minutes old.
 */
export const sharedEntries = <A>() => new Map<string, Entry<A>>();
export const createSharedReader = <A>(entries = sharedEntries<A>()) => {
  const put = (key: string, entry: Entry<A>) => {
    const previous = entries.get(key);
    if (previous !== undefined) {
      controls.delete(previous.control);
    }
    entries.set(key, entry);
    controls.add(entry.control);
    if (controls.size > MAX_ENTRIES) {
      const oldest = controls.values().next();
      if (oldest.done !== true) {
        oldest.value.evict();
        controls.delete(oldest.value);
      }
    }
  };
  const refresh = async (
    key: string,
    held: Entry<A>,
    load: (operation: Operation) => Promise<A>,
  ) => {
    // Evicted, or read by a visitor of a newer generation, while it waited for its turn.
    if (entries.get(key) !== held) {
      held.refreshing = false;
      return;
    }
    const at = Date.now();
    try {
      const value = await detached(load);
      // A newer generation (or eviction) owns the key now: this refresh no longer belongs here.
      if (entries.get(key) === held) {
        put(key, {
          at,
          control: held.control,
          done: true,
          refreshing: false,
          value: Promise.resolve(value),
        });
      }
    } catch {
      held.refreshing = false;
    }
  };
  const read = async (
    key: string,
    ttlMs: number,
    load: (operation: Operation) => Promise<A>,
    stale: boolean,
    generation: number | undefined,
    waitMs: number | undefined,
    renewable: boolean,
    ownTurns: boolean,
    visit: Visit,
    renewal = false,
  ): Promise<A> => {
    const found = entries.get(key);
    if (found !== undefined && speaksForNewer(found, generation)) {
      return await read(
        key,
        ttlMs,
        load,
        stale,
        generation,
        waitMs,
        renewable,
        ownTurns,
        visit,
        renewal,
      );
    }
    const held = ofGeneration(found, generation);
    if (held !== undefined) {
      if (!renewal) {
        held.control.hitAt = Date.now();
      }
      controls.delete(held.control);
      controls.add(held.control);
      if (Date.now() - held.at < ttlMs || !held.done) {
        visit.reason = held.done ? "hit" : "joined";
        return await within(held, waitMs, visit);
      }
      if (stale && Date.now() - held.at < MAX_STALE_MS) {
        visit.reason = "stale";
        if (!held.refreshing) {
          held.refreshing = true;
          const again = async () => await refresh(key, held, measuredFill(visit, "refresh", load));
          void followed(ownTurns ? again() : inRefreshTurn("stale", again));
        }
        return await held.value;
      }
    }
    let reason: CatalogWorkReason = found === undefined ? "miss" : "revision";
    if (renewal) {
      reason = "renewal";
    } else if (held !== undefined) {
      reason = "expired";
    }
    const fill = measuredFill(visit, reason, load);
    const replaced = settledOf(found);
    const before = readBefore(found, waitMs, renewal);
    const control: Control = {
      evict: () => {
        if (entries.get(key)?.control === control) {
          entries.delete(key);
        }
      },
      generation,
      hitAt: renewal && found !== undefined ? found.control.hitAt : Date.now(),
      renew: async (next) => {
        const current = entries.get(key)?.control.generation;
        if (current !== undefined && current >= next) {
          return;
        }
        try {
          const renewed: Visit = {
            origin: "detached",
            projection: visit.projection,
            reason: "renewal",
          };
          await read(key, ttlMs, load, stale, next, undefined, renewable, ownTurns, renewed, true);
        } catch {
          // Failed generations are evicted; the other renewals must continue.
        }
      },
      renewable,
    };
    const entry: Entry<A> = {
      at: Date.now(),
      control,
      done: false,
      refreshing: false,
      replaced,
      value: before === undefined ? followed(detached(fill)) : before.value,
    };
    if (before !== undefined) {
      entry.waiting = true;
      entry.value = followed(readAfter(before, entry, fill));
    }
    put(key, entry);
    const settle = async () => {
      try {
        await entry.value;
        entry.done = true;
      } catch {
        if (entries.get(key) === entry) {
          control.evict();
          controls.delete(control);
        }
      }
    };
    void settle();
    return await within(entry, waitMs, visit);
  };
  return async (
    key: string,
    ttlMs: number,
    load: (operation: Operation) => Promise<A>,
    {
      caller,
      generation,
      ownTurns = false,
      projection = "other",
      renewable = true,
      stale = false,
      waitMs,
    }: ReadOptions = {},
  ): Promise<A> => {
    const channel = await requestChannel();
    const scoped = async (operation: Operation) =>
      await inChannel(channel, async () => await load(operation));
    const visit: Visit = { origin: catalogWorkOrigin(), projection, reason: "miss" };
    return await measureCatalogWork(
      () => ({ ...visit, phase: "visit" }),
      async () =>
        await joined(
          read(
            `${channel}:${key}`,
            ttlMs,
            scoped,
            stale,
            generation,
            waitMs,
            renewable,
            ownTurns,
            visit,
          ),
          caller,
        ),
      caller?.signal,
    );
  };
};
