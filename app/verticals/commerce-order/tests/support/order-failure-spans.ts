// Test-only diagnostics of the native Order chain proof; never part of a deployment.
import { inspect } from 'node:util';
import { Cause, Exit, Predicate, Tracer } from 'effect';

/**
 * Test-only observation of the runtime's own spans. Commerce Order installs its own Tracer inside its handlers, so the
 * span class it creates is observed: the first failure of each selected span writes its duration and complete Cause to
 * stderr, which the parent redacts and shows only when the proof fails. A 503 Problem carries no cause, so this is how a
 * failed proof tells which Order step and owner refused and after how long.
 */
export const observeSelectedFailures = (selected: ReadonlySet<string>) => {
  const reported = new Set<string>();
  // The same ending NativeSpan performs (effect 4.1.4), followed by the observation.
  Tracer.NativeSpan.prototype.end = function end(this: Tracer.NativeSpan, endTime, exit) {
    if (Predicate.isTagged(this.status, 'Ended')) {
      return;
    }
    this.status = { _tag: 'Ended', endTime, exit, startTime: this.status.startTime };
    if (Exit.isSuccess(exit) || !selected.has(this.name) || reported.has(this.name)) {
      return;
    }
    reported.add(this.name);
    const elapsedMilliseconds = (endTime - this.startTime) / 1_000_000n;
    const diagnostic = `${this.name} failed after ${elapsedMilliseconds} ms\n${Cause.pretty(exit.cause)}\n${inspect(exit.cause, { colors: false, customInspect: false, depth: 8, maxStringLength: null })}`;
    process.stderr.write(`${diagnostic}\n`);
  };
};

/** The spans named by `ONTOS_ORDER_CHAIN_FAILURE_SPANS`, comma separated. */
export const selectedFailureSpans = (value: string | undefined): ReadonlySet<string> =>
  new Set((value ?? '').split(',').filter((name) => name.length > 0));
