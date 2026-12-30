import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { createOperation } from "@ontos/storefront-runtime";
import { clearFreshReads, createFreshReader } from "@/ontos/fresh-read";
import { storefrontRuntime } from "@/ontos/runtime";
import {
  applyLiveFrame,
  MERCHANDISE_OWNERS,
  resetLiveChanges,
  setLiveConnected,
} from "@/ontos/live-changes";

/** Any second owner group of the stream (the main Catalog, Pricing and Inventory). */
const ERP_OWNERS = ["catalog", "pricing", "inventory"] as const;

// The owner's state, changed by an "admin save"; every load records when it ran.
let owner = "N";
let loads = 0;
const load = async () => {
  loads += 1;
  return owner;
};
const ownerFailure = new Error("Owner unavailable");
const down = async () => {
  throw ownerFailure;
};
const caller = () => storefrontRuntime.runSync(createOperation());
// No background repeat inside these tests unless a test asks for it.
const timing = { intervalMs: 60_000, keepAliveMs: 0, maxAgeMs: 1500 };
const { latest: latestFreshRead, read: freshRead } = createFreshReader<string>();
const read = async (loader: () => Promise<string> = load, t = timing) => {
  const operation = caller();
  try {
    return await freshRead(t, loader, operation);
  } finally {
    operation.dispose();
  }
};

beforeEach(() => {
  resetLiveChanges();
  owner = "N";
  loads = 0;
  rstest.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  clearFreshReads();
  rstest.useRealTimers();
});

it("shares a young answer across visits and refreshes the first visit after expiry", async () => {
  expect(await read()).toBe("N");
  owner = "N+1";
  rstest.advanceTimersByTime(1000);
  const visits = await Promise.all(Array.from({ length: 20 }, () => read()));
  expect(visits).toEqual(Array.from({ length: 20 }, () => "N"));
  expect(loads).toBe(1);
  rstest.advanceTimersByTime(1000);
  expect(await read()).toBe("N+1");
  expect(loads).toBe(2);
});

it("never lets a read that started before a newer one replace the newer answer", async () => {
  const { promise, resolve: finishOld } = Promise.withResolvers<string>();
  const old = read(() => promise);
  rstest.advanceTimersByTime(2000);
  owner = "N+1";
  // The old read is too old to be joined: this visit starts its own, newer read.
  expect(await read()).toBe("N+1");
  finishOld("N");
  // The visit that waited for the old read gets its answer, but the shared answer stays the newer one.
  expect(await old).toBe("N");
  expect(await read(async () => "never read")).toBe("N+1");
});

it("keeps the last answer while the owner is down, and refuses it once it is 10 minutes old", async () => {
  expect(await read()).toBe("N");
  rstest.advanceTimersByTime(20_000);
  expect(await read(down)).toBe("N");
  rstest.advanceTimersByTime(580_000);
  await expect(read(down)).rejects.toBe(ownerFailure);
});

it("hands a caller that cannot wait the newest answer while a slow read goes on, never one 10 minutes old", async () => {
  expect(latestFreshRead()).toBeUndefined();
  expect(await read()).toBe("N");
  rstest.advanceTimersByTime(20_000);
  const { promise, resolve: finish } = Promise.withResolvers<string>();
  const slow = read(() => promise);
  expect(latestFreshRead()).toBe("N");
  finish("N+1");
  expect(await slow).toBe("N+1");
  expect(latestFreshRead()).toBe("N+1");
  rstest.advanceTimersByTime(600_000);
  expect(latestFreshRead()).toBeUndefined();
});

it("cancels only the waiting caller while another visit keeps waiting for the shared read", async () => {
  const { promise, resolve } = Promise.withResolvers<string>();
  const operation = caller();
  const waiting = freshRead(timing, () => promise, operation);
  const other = read(async () => "never read");
  operation.abort("cancelled");
  try {
    await expect(waiting).rejects.toMatchObject({ kind: "cancelled" });
  } finally {
    operation.dispose();
  }
  expect(latestFreshRead()).toBeUndefined();
  resolve("N+1");
  expect(await other).toBe("N+1");
  expect(await read(async () => "never read")).toBe("N+1");
});

it("preserves an owner failure with no kept answer and retries on the next visit", async () => {
  await expect(read(down)).rejects.toBe(ownerFailure);
  expect(latestFreshRead()).toBeUndefined();
  expect(await read()).toBe("N");
});

it("waits for the first answer but serves a kept answer after the visitor's 20 ms budget", async () => {
  rstest.useRealTimers();
  rstest.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const bounded = { ...timing, waitMs: 20 };
  const cold = Promise.withResolvers<string>();
  const first = read(() => cold.promise, bounded);
  await rstest.advanceTimersByTimeAsync(60);
  cold.resolve("N");
  expect(await first).toBe("N");

  rstest.advanceTimersByTime(2000);
  const slow = Promise.withResolvers<string>();
  const visit = read(() => slow.promise, bounded);
  await rstest.advanceTimersByTimeAsync(20);
  expect(await visit).toBe("N");
  const unbounded = read(async () => "never read");
  slow.resolve("N+1");
  expect(await unbounded).toBe("N+1");
  expect(await read(async () => "never read", bounded)).toBe("N+1");
});

it("repeats the read in the background while visits come, so a later visit gets a fresh answer at once", async () => {
  const polled = { intervalMs: 20, keepAliveMs: 1000, maxAgeMs: 400 };
  expect(await read(load, polled)).toBe("N");
  owner = "N+1";
  rstest.advanceTimersByTime(150);
  await expect.poll(() => latestFreshRead(), { interval: 5, timeout: 150 }).toBe("N+1");
  const before = loads;
  owner = "N+2";
  expect(await read(load, polled)).toBe("N+1");
  expect(loads).toBe(before);
  // Once the visits stop, the background read stops too.
  rstest.advanceTimersByTime(1200);
  const stopped = loads;
  // The poller sleeps on the native Node timer; no reads should occur over five more ticks.
  await sleep(100);
  expect(loads).toBe(stopped);
});

it("with the change stream open, serves the answer without an owner read until its owner changes, then reads again at once", async () => {
  const streamed = { intervalMs: 20, keepAliveMs: 2000, maxAgeMs: 50, owners: MERCHANDISE_OWNERS };
  setLiveConnected(true, Date.now() - 1);
  expect(await read(load, streamed)).toBe("N");
  // Older than maxAgeMs, yet no merchandise change: no owner read, no background repeat.
  rstest.advanceTimersByTime(120);
  owner = "unsaved";
  expect(await read(load, streamed)).toBe("N");
  expect(loads).toBe(1);
  // Another owner's change keeps the answer.
  applyLiveFrame("event: change\ndata: catalog");
  await sleep(30);
  expect(await read(load, streamed)).toBe("N");
  expect(loads).toBe(1);
  // An admin save: the background read repeats at the change, so the next visit takes the new state at once.
  owner = "N+1";
  rstest.advanceTimersByTime(1);
  applyLiveFrame("event: change\ndata: merchandise,shell");
  await expect.poll(() => latestFreshRead(), { interval: 1, timeout: 30 }).toBe("N+1");
  expect(loads).toBe(2);
  expect(await read(load, streamed)).toBe("N+1");
  expect(loads).toBe(2);
});

it("with the stream open, never serves an answer whose read started before its owner's change", async () => {
  const streamed = { ...timing, owners: ERP_OWNERS };
  setLiveConnected(true, Date.now() - 1);
  const { promise, resolve: finish } = Promise.withResolvers<string>();
  const started = Promise.withResolvers<null>();
  const running = read(async () => {
    started.resolve(null);
    return await promise;
  }, streamed);
  await started.promise;
  rstest.advanceTimersByTime(1);
  applyLiveFrame("event: change\ndata: pricing");
  finish("N");
  // The visit that waited gets its own read.
  expect(await running).toBe("N");
  owner = "N+1";
  // Only 1 ms old, but read before the price change: read again.
  expect(await read(load, streamed)).toBe("N+1");
  // A stream that opens again counts as a change of every owner.
  owner = "N+2";
  rstest.advanceTimersByTime(1);
  setLiveConnected(true);
  rstest.advanceTimersByTime(1);
  expect(await read(load, streamed)).toBe("N+2");
  // Without the stream the time bound applies again.
  owner = "N+3";
  setLiveConnected(false);
  expect(await read(load, streamed)).toBe("N+2");
  rstest.advanceTimersByTime(2000);
  expect(await read(load, streamed)).toBe("N+3");
});

it("keeps independent owner answers separate", async () => {
  const revision = createFreshReader<number>();
  const operation = caller();
  try {
    expect(await revision.read(timing, async () => 1, operation)).toBe(1);
  } finally {
    operation.dispose();
  }
  expect(await read()).toBe("N");
  expect(revision.latest()).toBe(1);
  expect(latestFreshRead()).toBe("N");
});

it("serves a quiet head during one slow renewal but waits for a reported change", async () => {
  const streamed = { ...timing, owners: MERCHANDISE_OWNERS, waitMs: 1000 };
  setLiveConnected(true, Date.now() - 1);
  expect(await read(load, streamed)).toBe("N");
  rstest.advanceTimersByTime(61_000);
  const gate = Promise.withResolvers<string>();
  const slow = async () => {
    loads += 1;
    return await gate.promise;
  };
  try {
    const visits = Promise.all([read(slow, streamed), read(slow, streamed)]);
    expect(await Promise.race([visits, sleep(100)])).toEqual(["N", "N"]);
    expect(loads).toBe(2);
    rstest.advanceTimersByTime(1);
    applyLiveFrame("event: change\ndata: merchandise");
    owner = "N+1";
    expect(await read(load, streamed)).toBe("N+1");
  } finally {
    gate.resolve("N");
  }
});
