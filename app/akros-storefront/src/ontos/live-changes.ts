import "server-only";
import type { Channel } from "./channel";
import { Console, Effect, Predicate } from "effect";
import { getConfig } from "./config";
import { forgetToken, storefrontAccessToken } from "./gateway";
import { storefrontRuntime } from "./runtime";
import { shellFetch } from "./shell-fetch";

// The Shell pushes one invalidation for every owner Action that commits for this storefront's company: the app ids of
// the owners it changed, never data (apps/shell-super-app/api/live-changes). The Storefront API edge admits the stream
// as the governed `GET /storefront/v1/live-changes` (access token, Channel, current application) and relays it. A shared owner answer (fresh-read.ts) stays
// current until the Shell names one of its owners, so an admin save is read again within a second of its commit and a
// visit between saves reads no owner at all. One stream per process, opened with the first shared read: a (re)connect
// counts as a change of every owner, since nothing tells what changed while there was no stream, and while there is none
// a shared answer is trusted only for its time bound.
const LIVE_CHANGES_PATH = "/commerce-storefront-api-api/storefront/v1/live-changes";
/** The hub pings every 25 s: a stream silent for longer is gone. */
const SILENCE_MS = 60_000;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** A stream that stayed open this long ended normally (the hub's 10-minute maximum age): reconnect at once. */
const HEALTHY_MS = 30_000;
const MAX_FRAME = 64_000;

/** Owner app ids of the shop catalogue: every product, Symmy-imported ones included, is a merchandise row. */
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
const FEED = Symbol.for("ontos.akros-storefront.live-changes");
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

/** The newest change of any of `owners` the stream reported (or its connect). */
const changedSince = (owners: readonly string[]) =>
  Math.max(feed.everyChangedAt, ...owners.map((owner) => feed.changedAt.get(owner) ?? 0));

/**
 * An answer whose read started at `startedAt` still holds: the stream is open and reported no change of `owners` after
 * the read started. A change arrives at least 250 ms after its commit (the hub coalesces), so a read that started at its
 * arrival already sees it.
 */
export const isCurrent = (startedAt: number, owners: readonly string[]): boolean =>
  feed.connected && startedAt >= changedSince(owners);

export const liveConnected = (): boolean => feed.connected;

/** When the stream last named one of `owners` itself: its (re)connect or reset names nobody. */
export const namedChangeAt = (owners: readonly string[]): number =>
  Math.max(0, ...owners.map((owner) => feed.changedAt.get(owner) ?? 0));

/** Calls `listener` at every change the stream reports, its connect and its loss, until the returned stop. */
export const onLiveChange = (listener: () => void): (() => void) => {
  feed.listeners.add(listener);
  return () => {
    feed.listeners.delete(listener);
  };
};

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
  let connected = false;
  for (const line of frame.split("\n")) {
    if (line.startsWith(":")) {
      connected ||= line.slice(1).trim() === "connected";
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /u, "");
    if (field === "event") {
      event = value;
    } else if (field === "data") {
      data = data === "" ? value : `${data}\n${value}`;
    }
  }
  if (connected) {
    setLiveConnected(true, at);
    return;
  }
  if (event === "reset") {
    feed.everyChangedAt = at;
  } else if (event === "change") {
    for (const app of data.split(",").map((name) => name.trim())) {
      if (app !== "") {
        feed.changedAt.set(app, at);
      }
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

/** One stream until it ends: resolves when the hub closes it, rejects when it cannot be opened or goes silent. */
export const followLiveChanges = async (owners: readonly string[], channel: Channel = "B2C") => {
  const { shellUrl } = getConfig();
  const token = await storefrontAccessToken(channel);
  const abort = new AbortController();
  let silence = setTimeout(() => abort.abort(), SILENCE_MS);
  try {
    const url = new URL(`${shellUrl}${LIVE_CHANGES_PATH}`);
    url.searchParams.set("owners", owners.join(","));
    const response = await shellFetch(url.href, {
      cache: "no-store",
      headers: {
        accept: "text/event-stream",
        authorization: `Bearer ${token}`,
        "ontos-channel": channel,
      },
      redirect: "manual",
      signal: abort.signal,
    });
    if (response.status !== 200 || response.body === null) {
      await response.body?.cancel();
      if (response.status === 401) {
        forgetToken(token);
      }
      throw new Error(`HTTP ${response.status}`);
    }
    storefrontRuntime.runSync(
      Console.info(`[ontos] live changes stream open for ${owners.join(",")}`),
    );
    const text = response.body.pipeThrough(new TextDecoderStream());
    let buffer = "";
    for await (const value of text.values({ preventCancel: true })) {
      clearTimeout(silence);
      silence = setTimeout(() => abort.abort(), SILENCE_MS);
      buffer += value.replaceAll("\r\n", "\n");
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

/** Opens the process's stream once (Next server only; a storefront without its client credentials has none). */
export const startLiveChanges = (channel: Channel = "B2C") => {
  if (
    feed.running ||
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.NEXT_PHASE === "phase-production-build" ||
    getConfig(channel).clientId === undefined
  ) {
    return;
  }
  feed.running = true;
  let failures = 0;
  void storefrontRuntime.runPromise(
    Effect.promise(async () => {
      const openedAt = Date.now();
      let problem: unknown;
      try {
        // Only the owners this storefront shares answers of.
        await followLiveChanges(MERCHANDISE_OWNERS, channel);
      } catch (error) {
        problem = error;
      }
      failures = Date.now() - openedAt >= HEALTHY_MS ? 0 : failures + 1;
      if (failures > 0) {
        const reason = problem === undefined ? "ended" : "failed";
        storefrontRuntime.runSync(
          Console.warn(
            `[ontos] live changes stream ${reason}; shared answers fall back to their time bound`,
            ...(problem === undefined
              ? []
              : [Predicate.isError(problem) ? problem.toString() : problem]),
          ),
        );
      }
      await pause(failures === 0 ? 0 : Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1)));
    }).pipe(Effect.forever),
  );
};
