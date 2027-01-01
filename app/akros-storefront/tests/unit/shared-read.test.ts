import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { storefrontRuntime } from "@/ontos/runtime";
import {
  clearSharedReads,
  createSharedReader,
  joined,
  RENEW_EVERY_MS,
  renewSharedReads,
  sharedEntries,
  sharedReadsSettled,
} from "@/ontos/shared-read";
import { inChannel } from "@/ontos/channel";
import { internalOrigin, observeCatalogWork, warmUpHeaders } from "@/ontos/shopper-requests";
import type { CatalogWorkWindow } from "@/ontos/shopper-requests";
import { nextRequest } from "../support/next-request";

beforeEach(() => {
  clearSharedReads();
  rstest.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  rstest.useRealTimers();
});

const sharedRead = createSharedReader<string>();
const ownerFailure = new Error("Owner unavailable");
const down = async () => {
  throw ownerFailure;
};

it("serves the replaced generation only to bounded callers while one replacement is pending", async () => {
  expect(await sharedRead("k", 15_000, async () => "R1", { generation: 1, waitMs: 20 })).toBe("R1");
  const { promise, resolve: finish } = Promise.withResolvers<string>();
  const first = sharedRead("k", 15_000, () => promise, { generation: 2, waitMs: 20 });
  const waiting = sharedRead("k", 15_000, async () => "never read", { generation: 2 });
  const bounded = () =>
    sharedRead("k", 15_000, async () => "never read", { generation: 2, waitMs: 20 });
  expect(await first).toBe("R1");
  expect(await bounded()).toBe("R1");
  finish("R2");
  expect(await waiting).toBe("R2");
  expect(await bounded()).toBe("R2");
});

it("renews at once, then folds every later generation of the next ten seconds into one more pass", async () => {
  rstest.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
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
  await setImmediate();
  expect(reads).toBe(2);
  // The pass is over, but an order storm must not start the next one yet.
  renewSharedReads(5);
  rstest.advanceTimersByTime(RENEW_EVERY_MS - 1);
  await setImmediate();
  expect(reads).toBe(2);
  rstest.advanceTimersByTime(1);
  await setImmediate();
  expect(reads).toBe(3);
  expect(await sharedRead("k", 15_000, load, { generation: 5, stale: true, waitMs: 0 })).toBe("R3");
  expect(reads).toBe(3);
});

it("leaves a one-off answer to the next visit instead of renewing it", async () => {
  let reads = 0;
  const load = async () => {
    reads += 1;
    return `R${reads}`;
  };
  await sharedRead("typed", 15_000, load, { generation: 1, renewable: false });
  renewSharedReads(2);
  await setImmediate();
  expect(reads).toBe(1);
  expect(await sharedRead("typed", 15_000, load, { generation: 2, renewable: false })).toBe("R2");
});

it("isolates result types even for equal keys", async () => {
  const numbers = createSharedReader<number>();
  expect(await sharedRead("same", 15_000, async () => "text")).toBe("text");
  expect(await numbers("same", 15_000, async () => 42)).toBe(42);
  expect(await sharedRead("same", 15_000, async () => "unused")).toBe("text");
  expect(await numbers("same", 15_000, async () => 43)).toBe(42);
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
    await setImmediate();
    expect(await sharedRead("k", 15_000, async () => "recovered")).toBe("recovered");
  } finally {
    caller.dispose();
  }
});

it("evicts rejected loads and disposes their owner even when a loader throws synchronously", async () => {
  const ownerOperations: Operation[] = [];
  const throwsSynchronously = (operation: Operation): Promise<string> => {
    ownerOperations.push(operation);
    throw ownerFailure;
  };
  await expect(sharedRead("k", 15_000, throwsSynchronously)).rejects.toBe(ownerFailure);
  expect(ownerOperations[0]?.signal.aborted).toBe(true);
  expect(await sharedRead("k", 15_000, async () => "recovered")).toBe("recovered");
});

it("serves stale values while exactly one refresh runs and never lets an old refresh replace a newer generation", async () => {
  expect(await sharedRead("k", 100, async () => "old", { generation: 1 })).toBe("old");
  rstest.advanceTimersByTime(101);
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
  await setImmediate();
  expect(await sharedRead("k", 100, async () => "unused", { generation: 2 })).toBe(
    "new generation",
  );
});

it("publishes a successful stale refresh, and retries rather than retaining a failed refresh", async () => {
  expect(await sharedRead("k", 100, async () => "old")).toBe("old");
  rstest.advanceTimersByTime(101);
  expect(await sharedRead("k", 100, down, { stale: true })).toBe("old");
  await setImmediate();
  expect(await sharedRead("k", 100, async () => "refreshed", { stale: true })).toBe("old");
  await setImmediate();
  expect(await sharedRead("k", 100, async () => "unused", { stale: true })).toBe("refreshed");
});

it("never serves a ten-minute-old value through stale reads or generation waitMs", async () => {
  expect(await sharedRead("stale", 100, async () => "old")).toBe("old");
  expect(await sharedRead("generation", 100, async () => "old", { generation: 1 })).toBe("old");
  rstest.advanceTimersByTime(600_000);
  await expect(sharedRead("stale", 100, down, { stale: true })).rejects.toBe(ownerFailure);
  await expect(sharedRead("generation", 100, down, { generation: 2, waitMs: 0 })).rejects.toBe(
    ownerFailure,
  );
});

it("shows the newest answer that has arrived while a later replacement is still read", async () => {
  expect(await sharedRead("k", 15_000, async () => "R1", { generation: 1 })).toBe("R1");
  const second = Promise.withResolvers<string>();
  const third = Promise.withResolvers<string>();
  expect(await sharedRead("k", 15_000, () => second.promise, { generation: 2, waitMs: 0 })).toBe(
    "R1",
  );
  const waiting = sharedRead("k", 15_000, async () => "unused", { generation: 2 });
  expect(await sharedRead("k", 15_000, () => third.promise, { generation: 3, waitMs: 0 })).toBe(
    "R1",
  );
  second.resolve("R2");
  expect(await waiting).toBe("R2");
  expect(await sharedRead("k", 15_000, async () => "unused", { generation: 3, waitMs: 0 })).toBe(
    "R2",
  );
  third.resolve("R3");
  expect(await sharedRead("k", 15_000, async () => "unused", { generation: 3 })).toBe("R3");
});

it("falls back immediately when the replacement fails, and does not cache that failure", async () => {
  expect(await sharedRead("k", 15_000, async () => "R1", { generation: 1 })).toBe("R1");
  expect(await sharedRead("k", 15_000, down, { generation: 2, waitMs: 10_000 })).toBe("R1");
  expect(await sharedRead("k", 15_000, async () => "R2", { generation: 2 })).toBe("R2");
});

it("renews only the 24 most recently visited keys, newest first and one at a time", async () => {
  const renewed: number[] = [];
  let generation = 1;
  let active = 0;
  let peak = 0;
  const visit = (index: number) =>
    sharedRead(
      String(index),
      15_000,
      async () => {
        if (generation === 1) {
          return "R1";
        }
        renewed.push(index);
        active += 1;
        peak = Math.max(peak, active);
        await setImmediate();
        active -= 1;
        return "R2";
      },
      { generation: 1 },
    );
  await Promise.all(Array.from({ length: 6 }, (_, index) => visit(index)));
  const visitEach = async (index: number): Promise<void> => {
    if (index < 30) {
      rstest.advanceTimersByTime(1);
      await visit(index);
      await visitEach(index + 1);
    }
  };
  await visitEach(6);
  generation = 2;
  renewSharedReads(2);
  await rstest.waitFor(() => expect(renewed).toHaveLength(24));
  await sharedReadsSettled();
  expect(peak).toBe(1);
  expect(renewed).toEqual(Array.from({ length: 24 }, (_, index) => 29 - index));
  expect(await sharedRead("6", 15_000, async () => "unused", { generation: 2 })).toBe("R2");
  expect(await sharedRead("5", 15_000, async () => "unused", { generation: 1 })).toBe("R1");
});

it("reads a changed answer at once for its visitor, and before the stale ones that wait", async () => {
  const gate = Promise.withResolvers<string>();
  const started: string[] = [];
  let changed = false;
  const load = (key: string) => async () => {
    started.push(key);
    return changed && key !== "visited" ? await gate.promise : `${key} ${changed ? 2 : 1}`;
  };
  // Texts carry no generation. The first one refreshed holds the turn, the second waits for it.
  const text = (key: string) => sharedRead(key, 15_000, load(key), { stale: true });
  const listing = (key: string, generation: number) =>
    sharedRead(key, 60_000, load(key), { generation, stale: true });
  await Promise.all([text("text a"), text("text b"), listing("visited", 1)]);
  rstest.advanceTimersByTime(1);
  await listing("other", 1);
  rstest.advanceTimersByTime(15_000);
  changed = true;
  started.length = 0;
  await Promise.all([text("text a"), text("text b")]);
  renewSharedReads(2);
  // Neither the running refresh nor the queue holds up the visitor of a changed answer.
  expect(await listing("visited", 2)).toBe("visited 2");
  expect(started).toEqual(["text a", "visited"]);
  gate.resolve("new");
  await rstest.waitFor(() => expect(started).toHaveLength(4));
  expect(started).toEqual(["text a", "visited", "other", "text b"]);
});

it("does not renew keys that no visitor has read in ten minutes", async () => {
  let reads = 0;
  const load = async () => {
    reads += 1;
    return "R1";
  };
  await sharedRead("k", 900_000, load, { generation: 1 });
  rstest.advanceTimersByTime(600_000);
  renewSharedReads(2);
  expect(await sharedRead("k", 900_000, async () => "unused", { generation: 1 })).toBe("R1");
  expect(reads).toBe(1);
});

it("joins the slug probe and page across bundles and ignores a late older revision", async () => {
  const entries = sharedEntries<string>();
  const probe = createSharedReader(entries);
  const page = createSharedReader(entries);
  const gate = Promise.withResolvers<string>();
  const first = probe("detail", 100, () => gate.promise, { generation: 2 });
  const second = page("detail", 100, down, { generation: 2 });
  gate.resolve("new");
  expect(await Promise.all([first, second])).toEqual(["new", "new"]);
  expect(await page("detail", 100, async () => "old", { generation: 1 })).toBe("new");
});

it("checks the hard age again when a replacement fails during the wait", async () => {
  await sharedRead("k", 100, async () => "old", { generation: 1 });
  rstest.advanceTimersByTime(599_999);
  const gate = Promise.withResolvers<string>();
  const read = sharedRead("k", 100, () => gate.promise, { generation: 2, waitMs: 200 });
  await setImmediate();
  rstest.advanceTimersByTime(2);
  gate.reject(ownerFailure);
  await expect(read).rejects.toBe(ownerFailure);
});

/** An owner whose reads end one by one, each with the state it had when it was asked. */
const slowOwner = () => {
  const running: PromiseWithResolvers<string>[] = [];
  const owner = { peak: 0, reads: 0, revision: 1 };
  const load = async () => {
    const { revision } = owner;
    const read = Promise.withResolvers<string>();
    running.push(read);
    owner.reads += 1;
    owner.peak = Math.max(owner.peak, running.length);
    await read.promise;
    return `R${revision}`;
  };
  const finish = async (failure?: Error) => {
    const read = running.shift();
    if (failure === undefined) {
      read?.resolve("");
    } else {
      read?.reject(failure);
    }
    await setImmediate();
  };
  const visit = async (revision: number, waitMs: number | undefined = 0) => {
    owner.revision = revision;
    return await sharedRead("k", 15_000, load, { generation: revision, waitMs });
  };
  return { finish, owner, visit };
};
const openedAtFirst = async () => {
  const slow = slowOwner();
  const first = slow.visit(1);
  await setImmediate();
  await slow.finish();
  expect(await first).toBe("R1");
  slow.owner.reads = 0;
  slow.owner.peak = 0;
  return slow;
};

it("reads a page once more, not once per change, while a slow read of it runs", async () => {
  const { finish, owner, visit } = await openedAtFirst();
  for (const revision of [2, 3, 4, 5, 6]) {
    // oxlint-disable-next-line no-await-in-loop -- Each visit comes after the change before it.
    expect(await visit(revision)).toBe("R1");
  }
  expect(owner.reads).toBe(1);
  await finish();
  // What the first read found is newer than what was kept, and is not thrown away.
  expect(await visit(6)).toBe("R2");
  expect(owner.reads).toBe(2);
  // The read that followed has begun: it speaks for the changes before that, not for a later one.
  expect(await visit(7)).toBe("R2");
  await finish();
  expect(await visit(7)).toBe("R6");
  await finish();
  expect(await visit(7)).toBe("R7");
  expect(owner).toMatchObject({ peak: 1, reads: 3 });
});

it("reads at once for a reader who has nothing else to show", async () => {
  const cold = slowOwner();
  const first = cold.visit(1);
  await setImmediate();
  const second = cold.visit(2);
  await setImmediate();
  expect(cold.owner.peak).toBe(2);
  await cold.finish();
  await cold.finish();
  expect(await Promise.all([first, second])).toEqual(["R1", "R2"]);

  clearSharedReads();
  const strict = await openedAtFirst();
  await strict.visit(2);
  const waiting = sharedRead("k", 15_000, async () => "R3 read at once", { generation: 3 });
  expect(await waiting).toBe("R3 read at once");
  await strict.finish();

  clearSharedReads();
  const outdated = await openedAtFirst();
  await outdated.visit(2);
  rstest.advanceTimersByTime(600_000);
  const late = outdated.visit(3);
  await setImmediate();
  expect(outdated.owner.peak).toBe(2);
  await outdated.finish();
  await outdated.finish();
  expect(await late).toBe("R3");
});

it("still reads the newest state when the read before it fails, and asks again when both do", async () => {
  const { finish, owner, visit } = await openedAtFirst();
  await visit(2);
  await visit(3);
  await finish(ownerFailure);
  expect(await visit(3)).toBe("R1");
  expect(owner.reads).toBe(2);
  await finish(ownerFailure);
  const again = visit(3);
  await setImmediate();
  await finish();
  expect(await again).toBe("R3");
});

/** What `work` left in the window: `phase reason origin projection outcome`, each with its count and items. */
const measured = async (work: () => Promise<void>) => {
  const windows: CatalogWorkWindow[] = [];
  const stop = observeCatalogWork((window) => {
    windows.push(window);
  });
  try {
    await work();
    await sharedReadsSettled();
    await setImmediate();
  } finally {
    stop();
  }
  return Object.fromEntries(
    windows.flatMap(({ work: totals }) =>
      totals.map(({ count, items, origin, outcome, phase, projection, reason }) => [
        [phase, reason, origin, projection, outcome].join(" "),
        [count, items],
      ]),
    ),
  );
};
const inRequest = async <A>(headers: Record<string, string>, work: () => Promise<A>) => {
  const context = nextRequest("http://shop.test/", { headers });
  try {
    return await context.run(work);
  } finally {
    await context.close();
  }
};

it("measures how each visit was answered apart from the read behind it", async () => {
  const options = { generation: 1, projection: "card", stale: true } as const;
  const visit = async (load: () => Promise<string>, more = {}) =>
    await inRequest(
      {},
      async () => await sharedRead("private key", 100, load, { ...options, ...more }),
    );
  const seen = await measured(async () => {
    const gate = Promise.withResolvers<string>();
    const first = visit(() => gate.promise);
    await setImmediate();
    const second = visit(down);
    await setImmediate();
    gate.resolve("R1");
    await Promise.all([first, second]);
    await visit(down);
    rstest.advanceTimersByTime(101);
    expect(await visit(async () => "R1 again")).toBe("R1");
    await sharedReadsSettled();
    expect(await visit(down, { generation: 2, waitMs: 10_000 })).toBe("R1 again");
  });
  expect(seen).toEqual({
    "fill miss visitor card ok": [1, 0],
    "fill refresh visitor card ok": [1, 0],
    "fill revision visitor card failed": [1, 0],
    "turn stale detached other ok": [1, 0],
    "visit hit visitor card ok": [1, 0],
    "visit joined visitor card ok": [1, 0],
    "visit miss visitor card ok": [1, 0],
    "visit replaced visitor card ok": [1, 0],
    "visit stale visitor card ok": [1, 0],
  });
  expect(JSON.stringify(seen)).not.toContain("private");
});

it("tells the warm-up from a visitor who uses its name, and from detached work", async () => {
  const own = { ...warmUpHeaders(), host: new URL(internalOrigin()).host };
  const seen = await measured(async () => {
    await inRequest(own, async () => await sharedRead("a", 100, async () => "a"));
    await inRequest(
      { ...own, "x-ontos-warm-up": "guessed" },
      async () => await sharedRead("b", 100, async () => "b"),
    );
    await inRequest(
      own,
      async () => await inChannel("B2C", async () => await sharedRead("c", 100, async () => "c")),
    );
  });
  expect(seen).toEqual({
    "fill miss detached other ok": [1, 0],
    "fill miss visitor other ok": [1, 0],
    "fill miss warmup other ok": [1, 0],
    "visit miss detached other ok": [1, 0],
    "visit miss visitor other ok": [1, 0],
    "visit miss warmup other ok": [1, 0],
  });
});

it("measures a visitor who leaves apart from the read that goes on", async () => {
  const caller = storefrontRuntime.runSync(createOperation());
  try {
    const seen = await measured(async () => {
      const gate = Promise.withResolvers<string>();
      const read = sharedRead("k", 100, () => gate.promise, { caller });
      await setImmediate();
      caller.abort("cancelled");
      await expect(read).rejects.toMatchObject({ kind: "cancelled" });
      gate.resolve("answer");
    });
    expect(seen).toEqual({
      "fill miss detached other ok": [1, 0],
      "visit miss detached other aborted": [1, 0],
    });
  } finally {
    caller.dispose();
  }
});

it("measures a renewal pass, what its limit left out and what folded into it", async () => {
  await Promise.all(
    Array.from(
      { length: 26 },
      async (_, key) => await sharedRead(String(key), 100, async () => "R1", { generation: 1 }),
    ),
  );
  const seen = await measured(async () => {
    // The visitor whose request saw the change owns none of the renewals.
    await inRequest({}, async () => {
      renewSharedReads(2);
      renewSharedReads(3);
    });
    await setImmediate();
  });
  expect(seen).toMatchObject({
    "fill renewal detached other ok": [24, 0],
    "pass folded detached other ok": [1, 0],
    "pass over-limit detached other ok": [1, 2],
    "pass selected detached other ok": [1, 24],
    "turn changed detached other ok": [24, 0],
  });
});
