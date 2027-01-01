import { performance } from "node:perf_hooks";
import { pid, stdout } from "node:process";

/** How busy the event loop was since the line before: numbers and a fixed name only. */
export interface EventLoopEvent {
  activeMs: number;
  /** UTC epoch milliseconds at the end of the window. */
  at: number;
  event: "storefront.event-loop.window";
  idleMs: number;
  /** Joins `storefront.runtime.summary`, which has this process's longest loop delay, CPU time and memory. */
  pid: number;
  /** From 0 (only waiting) to 1 (never waiting). */
  utilization: number;
}

const WINDOW_MS = 10_000;
const rounded = (value: number, steps: number) => Math.round(value * steps) / steps;

/**
 * One line every 10 seconds until it is stopped, and one for the rest at the stop. Node keeps these two sums anyway, so
 * nothing is added to a request. Returns how to stop.
 */
export const observeEventLoop = (
  emit: (event: EventLoopEvent) => void = (event) => {
    stdout.write(`${JSON.stringify(event)}\n`);
  },
  read: () => { active: number; idle: number } = () => performance.eventLoopUtilization(),
) => {
  let previous = read();
  const flush = () => {
    const current = read();
    const active = current.active - previous.active;
    const idle = current.idle - previous.idle;
    previous = current;
    if (active + idle <= 0) {
      return;
    }
    try {
      emit({
        activeMs: rounded(active, 10),
        at: Date.now(),
        event: "storefront.event-loop.window",
        idleMs: rounded(idle, 10),
        pid,
        utilization: rounded(active / (active + idle), 1000),
      });
    } catch {
      /* Diagnostics must not interrupt the server. */
    }
  };
  const interval = setInterval(flush, WINDOW_MS).unref();
  let stopped = false;
  return () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(interval);
    flush();
  };
};
