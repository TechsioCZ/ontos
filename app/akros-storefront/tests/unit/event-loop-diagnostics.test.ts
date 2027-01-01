import { afterEach, expect, it, rstest } from "@rstest/core";
import { observeEventLoop } from "@/ontos/event-loop-diagnostics";
import type { EventLoopEvent } from "@/ontos/event-loop-diagnostics";

afterEach(() => {
  rstest.useRealTimers();
});

it("reports each window on its own, the rest at the stop, and nothing after it", () => {
  rstest.useFakeTimers();
  const emit = rstest.fn<(event: EventLoopEvent) => void>();
  let sums = { active: 500, idle: 1500 };
  const stop = observeEventLoop(emit, () => sums);
  sums = { active: 3000, idle: 9000 };
  rstest.advanceTimersByTime(10_000);
  sums = { active: 12_000, idle: 10_000 };
  rstest.advanceTimersByTime(10_000);
  sums = { active: 12_000, idle: 12_000.04 };
  stop();
  sums = { active: 50_000, idle: 50_000 };
  stop();
  rstest.advanceTimersByTime(60_000);

  const line = { at: expect.any(Number), event: "storefront.event-loop.window", pid: process.pid };
  expect(emit.mock.calls).toEqual([
    [{ ...line, activeMs: 2500, idleMs: 7500, utilization: 0.25 }],
    [{ ...line, activeMs: 9000, idleMs: 1000, utilization: 0.9 }],
    [{ ...line, activeMs: 0, idleMs: 2000, utilization: 0 }],
  ]);
});

it("writes no line for a window without any measured time", () => {
  const emit = rstest.fn<(event: EventLoopEvent) => void>();
  observeEventLoop(emit, () => ({ active: 0, idle: 0 }))();
  expect(emit).not.toHaveBeenCalled();
});

it("measures this process's own loop", () => {
  const emit = rstest.fn<(event: EventLoopEvent) => void>();
  const stop = observeEventLoop(emit);
  const until = performance.now() + 50;
  while (performance.now() < until) {
    /* Holds the loop. */
  }
  stop();
  expect(emit).toHaveBeenCalledTimes(1);
  const [event] = emit.mock.calls[0] ?? [];
  expect(event?.activeMs).toBeGreaterThanOrEqual(45);
  expect(event?.utilization).toBeGreaterThan(0.9);
  expect(event?.utilization).toBeLessThanOrEqual(1);
});

it("keeps a failing log sink away from the server and goes on", () => {
  rstest.useFakeTimers();
  let sums = { active: 0, idle: 0 };
  const emit = rstest.fn<(event: EventLoopEvent) => void>(() => {
    throw new Error("closed");
  });
  const stop = observeEventLoop(emit, () => sums);
  sums = { active: 1, idle: 1 };
  expect(() => rstest.advanceTimersByTime(10_000)).not.toThrow();
  sums = { active: 2, idle: 2 };
  expect(stop).not.toThrow();
  expect(emit).toHaveBeenCalledTimes(2);
});
