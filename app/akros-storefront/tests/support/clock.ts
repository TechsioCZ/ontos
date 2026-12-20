import { setImmediate } from "node:timers/promises";
import { rstest } from "@rstest/core";

/** Advance retry delays, but yield to real HTTP between attempts. */
export const withRetryClock = async <T>(action: () => Promise<T>): Promise<T> => {
  rstest.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let settled = false;
    const run = async () => {
      try {
        return await action();
      } finally {
        settled = true;
      }
    };
    const advance = async (): Promise<void> => {
      await setImmediate();
      if (settled) {
        return;
      }
      if (rstest.getTimerCount() > 0) {
        await rstest.advanceTimersToNextTimerAsync();
      }
      await advance();
    };
    const pending = run();
    // Observe rejections immediately, but finish advancing before restoring real timers.
    await Promise.all([Promise.allSettled([pending]), advance()]);
    return await pending;
  } finally {
    rstest.useRealTimers();
  }
};
