import { requestChannel } from "./channel";
import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect } from "effect";
import { constVoid } from "effect/Function";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { isCurrent, liveConnected, nextLiveChange, startLiveChanges } from "./live-changes";
import { joined, MAX_STALE_MS } from "./shared-read";
import { storefrontRuntime } from "./runtime";

// An owner read whose answer every visitor shares while that answer is young. With `owners`, an answer is young until
// the Shell's change stream (live-changes.ts) names one of those owners after its read started, for at most a minute:
// the stream reports an admin save within about 300 ms of its commit and the read repeats at once, so the save shows on
// every visit a second later and a visit between saves reads no owner at all. Without the stream (or `owners`) an answer
// is young only while its read started at most `maxAgeMs` ago, so a save shows on every visit that `maxAgeMs` after it.
// While visitors keep coming, and for `keepAliveMs` after the last one, the read repeats in the background, one at a
// time: at each change of its owners (and every 30 s) while the stream is open, otherwise at most every `intervalMs`, so
// a visit takes the newest answer at once instead of waiting for the owner. A visit after a longer quiet waits for its
// own read. When a read fails, visits keep the newest answer for up to 10 minutes, as during an owner outage; a caller
// that cannot wait for a slow read takes that answer too (through `latest` or `waitMs`) while the read goes on for the
// visits after it.
interface Answer<A> {
  startedAt: number;
  value: A;
}
interface Pending<A> {
  answer: Promise<Answer<A>>;
  startedAt: number;
}
interface State<A> {
  demandAt: number;
  latest?: Answer<A>;
  load: (operation: Operation) => Promise<A>;
  pending?: Pending<A>;
  polling: boolean;
}
export interface FreshReadTiming {
  intervalMs: number;
  keepAliveMs: number;
  maxAgeMs: number;
  /** The owner app ids whose committed changes change the answer (`MERCHANDISE_OWNERS`). */
  owners?: readonly string[];
  /**
   * A visit waits at most this long for a read that is not young, then takes the newest answer (up to 10 minutes
   * old): an owner that answers in time still shows a save on the first visit, a slow one never holds the visit.
   */
  waitMs?: number;
}
/** An answer the change stream keeps current is still read again this often, and never trusted longer than a minute. */
const STREAM_REREAD_MS = 30_000;
const STREAM_TRUST_MS = 60_000;

/** The answer of a read that started at `startedAt` may still be served at `now`: the stream decides while it is open. */
const holds = (timing: FreshReadTiming, startedAt: number, now: number) =>
  timing.owners !== undefined && liveConnected()
    ? isCurrent(startedAt, timing.owners) && now - startedAt <= STREAM_TRUST_MS
    : now - startedAt <= timing.maxAgeMs;
let epoch = 0;

/** Tests: forget every answer and stop every background read. */
export const clearFreshReads = () => {
  epoch += 1;
};

const start = <A>(state: State<A>): Pending<A> => {
  const startedAt = Date.now();
  const operation = storefrontRuntime.runSync(createOperation());
  const loading = state.load(operation);
  let pending: Pending<A> | null = null;
  const load = async () => {
    try {
      const value = await loading;
      const answer = { startedAt, value };
      if (state.latest === undefined || state.latest.startedAt < startedAt) {
        state.latest = answer;
      }
      return answer;
    } finally {
      operation.dispose();
      if (state.pending === pending) {
        delete state.pending;
      }
    }
  };
  pending = { answer: load(), startedAt };
  state.pending = pending;
  return pending;
};

const pollOnce = async <A>(state: State<A>, timing: FreshReadTiming) => {
  const streamed = timing.owners !== undefined && liveConnected();
  const { latest } = state;
  if (
    streamed &&
    state.pending === undefined &&
    latest !== undefined &&
    isCurrent(latest.startedAt, timing.owners ?? []) &&
    Date.now() - latest.startedAt < STREAM_REREAD_MS
  ) {
    // Current: read again at the next change of its owners (or to renew its trust).
    await nextLiveChange(STREAM_REREAD_MS - (Date.now() - latest.startedAt));
    return;
  }
  const pending = state.pending ?? start(state);
  try {
    await pending.answer;
  } catch {
    // Keep polling after an owner outage; visitors can still use the last kept answer.
  }
  // Reads repeat at most every interval, even when owners change on every order.
  await sleep(Math.max(0, timing.intervalMs - (Date.now() - pending.startedAt)), undefined, {
    ref: false,
  });
};

const poll = async <A>(state: State<A>, timing: FreshReadTiming, owner: number) => {
  if (state.polling) {
    return;
  }
  state.polling = true;
  try {
    await storefrontRuntime.runPromise(
      Effect.whileLoop({
        body: () => Effect.promise(async () => await pollOnce(state, timing)),
        step: constVoid,
        while: () => owner === epoch && Date.now() - state.demandAt < timing.keepAliveMs,
      }),
    );
  } finally {
    state.polling = false;
  }
};

const kept = <A>(state: State<A> | null): Answer<A> | undefined => {
  const latest = state?.latest;
  return latest !== undefined && Date.now() - latest.startedAt < MAX_STALE_MS ? latest : undefined;
};

/** `answer`, or after `waitMs` the newest kept answer while the read goes on for the visits after it. */
const within = async <A>(
  answer: Promise<A>,
  waitMs: number | undefined,
  state: State<A>,
): Promise<A> => {
  if (waitMs === undefined || kept(state) === undefined) {
    return await answer;
  }
  const timeout = Promise.withResolvers<A>();
  const timer = setTimeout(() => {
    const newest = kept(state);
    if (newest !== undefined) {
      timeout.resolve(newest.value);
    }
  }, waitMs);
  try {
    return await Promise.race([answer, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
};

const newestOrAnswer = async <A>(pending: Pending<A>, state: State<A>): Promise<A> => {
  try {
    const { value } = await pending.answer;
    return value;
  } catch (error) {
    const newest = kept(state);
    if (newest !== undefined) {
      return newest.value;
    }
    throw error;
  }
};

/** One shared answer, scoped to a single owner read and result type. */
export const createFreshReader = <A>() => {
  let state: State<A> | null = null;
  let stateEpoch = epoch;
  const currentState = () => {
    if (stateEpoch !== epoch) {
      state = null;
      stateEpoch = epoch;
    }
    return state;
  };
  const latest = (timing?: FreshReadTiming) => {
    const answer = kept(currentState());
    return answer !== undefined &&
      (timing === undefined || holds(timing, answer.startedAt, Date.now()))
      ? answer.value
      : undefined;
  };
  const read = async (
    timing: FreshReadTiming,
    load: (operation: Operation) => Promise<A>,
    caller: Operation,
  ): Promise<A> => {
    const current = currentState() ?? { demandAt: 0, load, polling: false };
    state = current;
    // The newest visit's loader reads for the visits after it.
    current.load = load;
    const now = Date.now();
    current.demandAt = now;
    if (timing.owners !== undefined) {
      startLiveChanges(await requestChannel());
    }
    void poll(current, timing, epoch);
    const young = (startedAt: number) => holds(timing, startedAt, now);
    if (current.latest !== undefined && young(current.latest.startedAt)) {
      return current.latest.value;
    }
    const pending =
      current.pending !== undefined && young(current.pending.startedAt)
        ? current.pending
        : start(current);
    return await joined(within(newestOrAnswer(pending, current), timing.waitMs, current), caller);
  };
  return { latest, read };
};
