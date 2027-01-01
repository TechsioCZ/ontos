import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import {
  clearSharedReads,
  createSharedReader,
  RENEW_EVERY_MS,
  renewSharedReads,
} from "@/ontos/shared-read";

beforeEach(() => {
  clearSharedReads();
  rstest.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  clearSharedReads();
  rstest.useRealTimers();
});

/** An owner that answers with the revision it had when asked. Every read of revision 2 of `slow` is held. */
const churningOwner = () => {
  const sharedRead = createSharedReader<number>();
  const held = Promise.withResolvers<null>();
  const answered = new Map<string, number>();
  const started: string[] = [];
  /** Reads that could only bring what the same key had already been answered with. */
  const repeated: string[] = [];
  let current = 1;
  const visit = async (key: string) =>
    await sharedRead(
      key,
      60_000,
      async () => {
        const revision = current;
        started.push(`${key} ${revision}`);
        if (answered.get(key) === revision) {
          repeated.push(`${key} ${revision}`);
        }
        if (key === "slow" && revision === 2) {
          await held.promise;
        }
        answered.set(key, revision);
        return revision;
      },
      { generation: current, stale: true },
    );
  const publish = (revision: number) => {
    current = revision;
    renewSharedReads(revision);
  };
  const release = async () => {
    held.resolve(null);
    await setImmediate();
  };
  return { publish, release, repeated, started, visit };
};

it("does not read an answer again that already holds the newest revision of a burst", async () => {
  const { publish, release, repeated, started, visit } = churningOwner();
  await visit("queued");
  // The newest visit is renewed first, so `slow` holds the turn that `queued` waits for.
  rstest.advanceTimersByTime(1);
  await visit("slow");
  publish(2);
  await setImmediate();
  publish(3);
  publish(4);
  await release();
  // `queued` was asked after revision 4 was announced: the pass that follows has only `slow` left to read.
  expect(started).toContain("queued 4");
  rstest.advanceTimersByTime(RENEW_EVERY_MS);
  await setImmediate();
  expect(await Promise.all([visit("queued"), visit("slow")])).toEqual([4, 4]);
  expect(repeated).toEqual([]);
});

it("does not pass off a read that began before the newest revision as that revision", async () => {
  const { publish, release, started, visit } = churningOwner();
  await visit("slow");
  publish(2);
  await setImmediate();
  expect(started).toContain("slow 2");
  publish(3);
  await release();
  // No time has passed: the visitor does not wait for the next pass.
  expect(await visit("slow")).toBe(3);
  rstest.advanceTimersByTime(RENEW_EVERY_MS);
  await setImmediate();
  expect(await visit("slow")).toBe(3);
});
