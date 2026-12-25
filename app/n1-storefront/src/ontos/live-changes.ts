import "server-only";
import { Effect, Option, Predicate } from "effect";
import { readConfiguration } from "./config";
import type { StorefrontConfiguration } from "./config";
import { refusedToken, STOREFRONT_API_PATH, storefrontAccessToken } from "./edge";
import { storefrontRuntime } from "./runtime";

// The Shell pushes one invalidation for every owner Action that commits for this storefront's company: the app ids of
// the owners it changed, never data. The Storefront API edge admits the stream as the governed
// `GET /storefront/v1/live-changes` (the storefront's access token, Channel, current application) and relays it, as for
// the AKROS storefront, whose src/ontos/live-changes.ts this follows. A shared owner answer (fresh-read.ts) stays
// current until the stream names one of its owners. One stream per process, opened with the first shared read: a
// (re)connect counts as a change of every owner, since nothing tells what changed while there was no stream, and while
// there is none a shared answer is trusted only for its time bound.
/** The hub pings every 25 s: a stream silent for longer is gone. */
const SILENCE_MS = 60_000;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** A stream that stayed open this long ended normally (the hub's 10-minute maximum age): reconnect at once. */
const HEALTHY_MS = 30_000;
const MAX_FRAME = 64_000;

/** The owner app ids of the catalogue: every write of a product, category, market or stock is a merchandise Action. */
export const MERCHANDISE_OWNERS = ["merchandise"] as const;

interface Feed {
  /** The newest change of each owner app id (ms). */
  changedAt: Map<string, number>;
  connected: boolean;
  /** When the current stream opened or the hub asked to revalidate everything (ms). */
  everyChangedAt: number;
  listeners: Set<() => void>;
  running: boolean;
}
// The route handlers and the server components are separate bundles of one process: the stream and its state are
// process-wide.
const FEED = Symbol.for("ontos.n1-storefront.live-changes");
// SAFETY: this module alone owns the process-wide symbol and initializes its value with blank().
const store = globalThis as typeof globalThis & { [FEED]?: Feed };
const blank = (): Feed => ({
  changedAt: new Map(),
  connected: false,
  everyChangedAt: 0,
  listeners: new Set(),
  running: false,
});
store[FEED] ??= blank();
const feed: Feed = store[FEED];

const notify = () => {
  // A listener removes itself; deleting the visited entry of a Set does not disturb its iteration.
  for (const listener of feed.listeners) {
    listener();
  }
};

export const liveConnected = (): boolean => feed.connected;

/**
 * An answer whose read started at `startedAt` still holds: the stream is open and reported no change of `owners` after
 * the read started. A change arrives at least 250 ms after its commit (the hub coalesces), so a read that started at its
 * arrival already sees it.
 */
export const isCurrent = (startedAt: number, owners: readonly string[]): boolean =>
  feed.connected &&
  startedAt >=
    Math.max(feed.everyChangedAt, ...owners.map((owner) => feed.changedAt.get(owner) ?? 0));

/** Resolves at the next change the stream reports (or its connect or loss), or after `ms`. */
export const nextLiveChange = async (ms: number): Promise<void> => {
  const pending: PromiseWithResolvers<void> = Promise.withResolvers();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const done = () => {
    if (timer !== null) {
      clearTimeout(timer);
    }
    feed.listeners.delete(done);
    pending.resolve();
  };
  timer = setTimeout(done, ms);
  timer.unref?.();
  feed.listeners.add(done);
  await pending.promise;
};

export const setLiveConnected = (connected: boolean, at = Date.now()) => {
  feed.connected = connected;
  if (connected) {
    feed.everyChangedAt = at;
  }
  notify();
};

/** Applies one Server-Sent Events frame of the hub: `: connected`, `event: change` with app ids, or `event: reset`. */
export const applyLiveFrame = (frame: string, at = Date.now()) => {
  let event = "message";
  let data = "";
  for (const line of frame.split("\n")) {
    if (line === ": connected") {
      setLiveConnected(true, at);
      return;
    }
    if (line.startsWith("event: ")) {
      event = line.slice("event: ".length);
    } else if (line.startsWith("data: ")) {
      data = line.slice("data: ".length);
    }
  }
  if (event === "reset") {
    feed.everyChangedAt = at;
  } else if (event === "change") {
    for (const app of data.split(",")) {
      feed.changedAt.set(app, at);
    }
  } else {
    return;
  }
  notify();
};

/** Tests: forget the stream state (the stream itself runs only in the Next server). */
export const resetLiveChanges = () => {
  const { listeners, running } = feed;
  Object.assign(feed, blank(), { listeners, running });
};

const pause = async (ms: number) => {
  const pending: PromiseWithResolvers<void> = Promise.withResolvers();
  setTimeout(pending.resolve, ms).unref?.();
  await pending.promise;
};

/**
 * One stream until it ends: resolves when the hub closes it, rejects when it cannot be opened or goes silent. It is read
 * with the native `fetch`: the storefront's HttpClient bounds each answer's size and time, which a feed that lasts for
 * minutes outlives.
 */
export const followLiveChanges = async (
  config: StorefrontConfiguration,
  owners: readonly string[],
) => {
  const abort = new AbortController();
  let silence = setTimeout(() => abort.abort(), SILENCE_MS);
  try {
    const token = await storefrontRuntime.runPromise(storefrontAccessToken(config), {
      signal: abort.signal,
    });
    const url = new URL(`${config.shellUrl}${STOREFRONT_API_PATH}/live-changes`);
    url.searchParams.set("owners", owners.join(","));
    const response = await fetch(url, {
      cache: "no-store",
      headers: {
        accept: "text/event-stream",
        authorization: `Bearer ${token}`,
        "ontos-channel": "B2C",
      },
      redirect: "manual",
      signal: abort.signal,
    });
    if (response.status !== 200 || response.body === null) {
      await response.body?.cancel();
      if (response.status === 401) {
        refusedToken(config, token);
      }
      throw new Error(`HTTP ${response.status}`);
    }
    const text = response.body.pipeThrough(new TextDecoderStream());
    let buffer = "";
    for await (const value of text.values({ preventCancel: true })) {
      clearTimeout(silence);
      silence = setTimeout(() => abort.abort(), SILENCE_MS);
      buffer += value;
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        applyLiveFrame(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
      }
      if (buffer.length > MAX_FRAME) {
        throw new Error("frame too large");
      }
    }
  } finally {
    clearTimeout(silence);
    abort.abort();
    setLiveConnected(false);
  }
};

/** Opens the process's stream once (Next server only; a storefront without its configuration has none). */
export const startLiveChanges = () => {
  if (
    feed.running ||
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.NEXT_PHASE === "phase-production-build"
  ) {
    return;
  }
  const configuration = storefrontRuntime.runSync(Effect.option(readConfiguration(process.env)));
  if (Option.isNone(configuration)) {
    return;
  }
  const config = configuration.value;
  feed.running = true;
  let failures = 0;
  const follow = async () => {
    const openedAt = Date.now();
    let problem = "ended";
    try {
      await followLiveChanges(config, MERCHANDISE_OWNERS);
    } catch (error) {
      problem = Predicate.isError(error) ? error.toString() : "failed";
    }
    failures = Date.now() - openedAt >= HEALTHY_MS ? 0 : failures + 1;
    return problem;
  };
  storefrontRuntime.runFork(
    Effect.gen(function* followAgain() {
      const problem = yield* Effect.promise(follow);
      if (failures > 0) {
        yield* Effect.logWarning("N1 live changes stream lost; the catalogue is polled").pipe(
          Effect.annotateLogs({ failures, problem }),
        );
        yield* Effect.promise(
          async () => await pause(Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1))),
        );
      }
    }).pipe(Effect.forever),
  );
};
