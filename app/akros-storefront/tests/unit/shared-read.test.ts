import { setTimeout as later } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { storefrontRuntime } from "@/ontos/runtime";
import {
  clearSharedReads,
  createSharedReader,
  joined,
  MAX_STALE_MS,
  renewSharedReads,
} from "@/ontos/shared-read";

beforeEach(() => {
  clearSharedReads();
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => vi.useRealTimers());

const sharedRead = createSharedReader<string>();
const down = async () => {
  throw new Error("owner down");
};

it("with waitMs, serves the replaced generation's answer while the new generation's first read is slow", async () => {
  expect(await sharedRead("k", 15_000, async () => "R1", { generation: 1, waitMs: 20 })).toBe("R1");
  const { promise, resolve: finish } = Promise.withResolvers<string>();
  const slow = async () => await promise;
  expect(await sharedRead("k", 15_000, slow, { generation: 2, waitMs: 20 })).toBe("R1");
  // The next reader of the new generation joins that read instead of starting another one.
  expect(
    await sharedRead("k", 15_000, async () => "never read", { generation: 2, waitMs: 20 }),
  ).toBe("R1");
  finish("R2");
  await later(0);
  expect(
    await sharedRead("k", 15_000, async () => "never read", { generation: 2, waitMs: 20 }),
  ).toBe("R2");
});

it("a new generation read again in the background reaches the first visit after it, once per generation", async () => {
  let reads = 0;
  const load = async () => {
    reads += 1;
    return `R${reads}`;
  };
  expect(await sharedRead("k", 15_000, load, { generation: 1, stale: true, waitMs: 0 })).toBe("R1");
  renewSharedReads(2);
  // Announced while the pass for 2 runs: folded into one more pass, for the newest only.
  renewSharedReads(3);
  renewSharedReads(4);
  await later(5);
  expect(reads).toBe(3);
  expect(await sharedRead("k", 15_000, load, { generation: 4, stale: true, waitMs: 0 })).toBe("R3");
  expect(reads).toBe(3);
});

it("without waitMs, a new generation waits for its own read", async () => {
  expect(await sharedRead("k", 15_000, async () => "R1", { generation: 1 })).toBe("R1");
  const read = sharedRead(
    "k",
    15_000,
    async () => {
      await later(40);
      return "R2";
    },
    { generation: 2 },
  );
  expect(await read).toBe("R2");
});

it("isolates result types even for equal keys, and clears every namespace", async () => {
  const numbers = createSharedReader<number>();
  expect(await sharedRead("same", 15_000, async () => "text")).toBe("text");
  expect(await numbers("same", 15_000, async () => 42)).toBe(42);
  expect(await sharedRead("same", 15_000, async () => "unused")).toBe("text");
  clearSharedReads();
  expect(await sharedRead("same", 15_000, async () => "new text")).toBe("new text");
  expect(await numbers("same", 15_000, async () => 43)).toBe(43);
});

it("shares one 200-entry LRU bound across namespaces and touches entries on reads", async () => {
  const numbers = createSharedReader<number>();
  expect(await sharedRead("oldest", 15_000, async () => "kept")).toBe("kept");
  await Promise.all(
    Array.from(
      { length: 199 },
      async (_, index) => await numbers(String(index), 15_000, async () => index),
    ),
  );
  expect(await sharedRead("oldest", 15_000, async () => "unused")).toBe("kept");
  await numbers("overflow", 15_000, async () => 199);
  expect(await sharedRead("oldest", 15_000, async () => "unused")).toBe("kept");
  expect(await numbers("0", 15_000, async () => 1000)).toBe(1000);
  expect(await numbers("2", 15_000, async () => 2000)).toBe(2);
});

it("coalesces pending loads while cancellation stops only the caller, then disposes the owner", async () => {
  const caller = storefrontRuntime.runSync(createOperation());
  const ownerOperations: Operation[] = [];
  const { promise, resolve } = Promise.withResolvers<string>();
  const load = async (operation: Operation) => {
    ownerOperations.push(operation);
    return await promise;
  };
  try {
    const cancelled = sharedRead("k", 15_000, load, { caller });
    const other = sharedRead("k", 15_000, load);
    caller.abort("cancelled");
    await expect(cancelled).rejects.toMatchObject({ kind: "cancelled" });
    expect(ownerOperations).toHaveLength(1);
    expect(ownerOperations[0]?.signal.aborted).toBe(false);
    resolve("answer");
    expect(await other).toBe("answer");
    expect(ownerOperations[0]?.signal.aborted).toBe(true);
    expect(await sharedRead("k", 15_000, async () => "unused")).toBe("answer");
  } finally {
    caller.dispose();
  }
});

it.each(["resolve", "reject"] as const)(
  "keeps cancellation when the owner will %s later in the same turn",
  async (settle) => {
    const caller = storefrontRuntime.runSync(createOperation());
    const pending = Promise.withResolvers<string>();
    try {
      const waiting = joined(pending.promise, caller);
      caller.abort("cancelled");
      if (settle === "resolve") {
        pending.resolve("answer");
      } else {
        pending.reject(new Error("owner down"));
      }
      await expect(waiting).rejects.toMatchObject({ kind: "cancelled" });
    } finally {
      caller.dispose();
    }
  },
);

it("observes a failing read even when the caller has already cancelled", async () => {
  const caller = storefrontRuntime.runSync(createOperation());
  try {
    caller.abort("cancelled");
    await expect(sharedRead("k", 15_000, down, { caller })).rejects.toMatchObject({
      kind: "cancelled",
    });
    // Give Node a turn to report an unobserved rejection before retrying.
    await later(0);
    expect(await sharedRead("k", 15_000, async () => "recovered")).toBe("recovered");
  } finally {
    caller.dispose();
  }
});

it("evicts rejected loads and disposes their owner even when a loader throws synchronously", async () => {
  const ownerOperations: Operation[] = [];
  const throwsSynchronously = (operation: Operation): Promise<string> => {
    ownerOperations.push(operation);
    throw new Error("owner down");
  };
  await expect(sharedRead("k", 15_000, throwsSynchronously)).rejects.toThrow("owner down");
  expect(ownerOperations[0]?.signal.aborted).toBe(true);
  expect(await sharedRead("k", 15_000, async () => "recovered")).toBe("recovered");
});

it("serves stale values while exactly one refresh runs and never lets an old refresh replace a newer generation", async () => {
  expect(await sharedRead("k", 100, async () => "old", { generation: 1 })).toBe("old");
  vi.advanceTimersByTime(101);
  const { promise, resolve } = Promise.withResolvers<string>();
  let refreshes = 0;
  const refresh = async () => {
    refreshes += 1;
    return await promise;
  };
  const options = { generation: 1, stale: true };
  expect(await sharedRead("k", 100, refresh, options)).toBe("old");
  expect(await sharedRead("k", 100, refresh, options)).toBe("old");
  expect(refreshes).toBe(1);
  expect(await sharedRead("k", 100, async () => "new generation", { generation: 2 })).toBe(
    "new generation",
  );
  resolve("old refresh");
  await later(0);
  expect(await sharedRead("k", 100, async () => "unused", { generation: 2 })).toBe(
    "new generation",
  );
});

it("publishes a successful stale refresh, and retries rather than retaining a failed refresh", async () => {
  expect(await sharedRead("k", 100, async () => "old")).toBe("old");
  vi.advanceTimersByTime(101);
  expect(await sharedRead("k", 100, down, { stale: true })).toBe("old");
  await later(0);
  expect(await sharedRead("k", 100, async () => "refreshed", { stale: true })).toBe("old");
  await later(0);
  expect(await sharedRead("k", 100, async () => "unused", { stale: true })).toBe("refreshed");
});

it("never serves a ten-minute-old value through stale reads or generation waitMs", async () => {
  expect(await sharedRead("stale", 100, async () => "old")).toBe("old");
  expect(await sharedRead("generation", 100, async () => "old", { generation: 1 })).toBe("old");
  vi.advanceTimersByTime(MAX_STALE_MS);
  await expect(sharedRead("stale", 100, down, { stale: true })).rejects.toThrow("owner down");
  await expect(sharedRead("generation", 100, down, { generation: 2, waitMs: 0 })).rejects.toThrow(
    "owner down",
  );
});

it("keeps the settled generation through overlapping replacements without publishing superseded reads", async () => {
  expect(await sharedRead("k", 15_000, async () => "R1", { generation: 1 })).toBe("R1");
  const second = Promise.withResolvers<string>();
  const third = Promise.withResolvers<string>();
  expect(
    await sharedRead("k", 15_000, async () => await second.promise, { generation: 2, waitMs: 0 }),
  ).toBe("R1");
  expect(
    await sharedRead("k", 15_000, async () => await third.promise, { generation: 3, waitMs: 0 }),
  ).toBe("R1");
  second.resolve("R2");
  await later(0);
  expect(await sharedRead("k", 15_000, async () => "unused", { generation: 3, waitMs: 0 })).toBe(
    "R1",
  );
  third.resolve("R3");
  await later(0);
  expect(await sharedRead("k", 15_000, async () => "unused", { generation: 3 })).toBe("R3");
});

it("falls back immediately when the replacement fails, and does not cache that failure", async () => {
  expect(await sharedRead("k", 15_000, async () => "R1", { generation: 1 })).toBe("R1");
  expect(await sharedRead("k", 15_000, down, { generation: 2, waitMs: 10_000 })).toBe("R1");
  expect(await sharedRead("k", 15_000, async () => "R2", { generation: 2 })).toBe("R2");
});

it("renews only the 24 most recently visited keys with at most four concurrent owner loads", async () => {
  const gate = Promise.withResolvers<string>();
  const renewed: number[] = [];
  let generation = 1;
  let active = 0;
  let peak = 0;
  const start = Date.now();
  await Promise.all(
    Array.from({ length: 30 }, async (_, index) => {
      vi.setSystemTime(start + index);
      await sharedRead(
        String(index),
        15_000,
        async () => {
          if (generation === 1) {
            return "R1";
          }
          renewed.push(index);
          active += 1;
          peak = Math.max(peak, active);
          try {
            return await gate.promise;
          } finally {
            active -= 1;
          }
        },
        { generation: 1 },
      );
    }),
  );
  generation = 2;
  renewSharedReads(2);
  expect(renewed).toEqual([29, 28, 27, 26]);
  expect(active).toBe(4);
  gate.resolve("R2");
  await later(5);
  expect(peak).toBe(4);
  expect(active).toBe(0);
  expect(renewed).toEqual(Array.from({ length: 24 }, (_, index) => 29 - index));
  expect(await sharedRead("29", 15_000, async () => "unused", { generation: 2 })).toBe("R2");
  expect(await sharedRead("5", 15_000, async () => "unused", { generation: 1 })).toBe("R1");
});

it("does not renew keys that no visitor has read in ten minutes", async () => {
  let reads = 0;
  const load = async () => {
    reads += 1;
    return "R1";
  };
  await sharedRead("k", 15_000, load, { generation: 1 });
  vi.advanceTimersByTime(MAX_STALE_MS);
  renewSharedReads(2);
  await later(0);
  expect(reads).toBe(1);
});
