import { Effect } from 'effect';

interface BusyProcess {
  readonly count: number;
  readonly kinds: readonly (keyof typeof globalThis.crypto.subtle)[];
  readonly millis: number;
}

/** One stretch without the event loop, as a long piece of work is. */
const occupyProcess = (millis: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, millis);
};

/** Counts the WebCrypto steps of these kinds as callers take them up, and occupies the process at the `count`th. */
const occupyAtStep = ({ count, kinds, millis }: BusyProcess) => {
  const { subtle } = globalThis.crypto;
  const taken = { steps: 0 };
  const take = <Step>(step: Step) => {
    taken.steps += 1;
    if (taken.steps === count) {
      // oxlint-disable-next-line effect-native/no-native-timers -- The caller must start the step, and any limit on it, before the process stops and before the event loop turns; no Effect clock orders that; remove-when: Effect offers a microtask.
      queueMicrotask(() => {
        occupyProcess(millis);
      });
    }
    return step;
  };
  for (const kind of kinds) {
    const step = subtle[kind];
    Object.defineProperty(subtle, kind, { configurable: true, get: take.bind(undefined, step) });
  }
  return taken;
};

const restoreSteps = (kinds: BusyProcess['kinds']) => {
  for (const kind of kinds) {
    Reflect.deleteProperty(globalThis.crypto.subtle, kind);
  }
};

/**
 * Runs `effect` in a process that becomes busy for `millis` when it takes up its `count`th WebCrypto step of these
 * kinds. The step has started and has not been answered; until the time is over no timer, no answer and no other
 * request runs, and every timer that ended meanwhile is due before the answer arrives. That is what a live request
 * meets. Needs the live clock. Dies when `effect` never took up that step, so a test cannot pass without it.
 */
export const whileProcessIsBusy =
  (busy: BusyProcess) =>
  <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => occupyAtStep(busy)),
      (taken) =>
        Effect.tap(effect, () => (taken.steps < busy.count ? Effect.die('The process was never busy') : Effect.void)),
      () =>
        Effect.sync(() => {
          restoreSteps(busy.kinds);
        }),
    );
