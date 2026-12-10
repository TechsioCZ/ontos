import { Clock, Effect } from 'effect';

import type { HarnessOutcome, HarnessPhase, HarnessStepError } from './outcomes.mts';

/*
 * Sequential timing of one request class (P-8: no hidden retries, errors counted against the class). Each sample is
 * one request issued after the previous answer arrived; a failed request is counted as an error and its time is kept,
 * because a fast refusal is not delivery.
 */

/** Rulings P (rulings-perf.md): uncached budgets for one request, worst case included. */
export const SEARCH_LOCAL_BUDGETS_MS = {
  fullSearch: 800,
  listing: 800,
  other: 1000,
  suggestions: 300,
} as const;

const percentile = (sorted: readonly number[], fraction: number): number => {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? 0;
};

export interface TimingRequest<R> {
  readonly budgetMs: number;
  readonly phase: HarnessPhase;
  readonly request: Effect.Effect<unknown, HarnessStepError, R>;
  readonly samples: number;
  readonly step: string;
}

export const timeSequential = <R,>(input: TimingRequest<R>): Effect.Effect<HarnessOutcome, never, R> =>
  Effect.gen(function* timeRequests() {
    const durations: number[] = [];
    let errors = 0;
    for (let sample = 0; sample < input.samples; sample += 1) {
      const startedAt = yield* Clock.currentTimeMillis;
      const succeeded = yield* Effect.match(input.request, { onFailure: () => false, onSuccess: () => true });
      const endedAt = yield* Clock.currentTimeMillis;
      durations.push(endedAt - startedAt);
      errors += succeeded ? 0 : 1;
    }
    const sorted = durations.toSorted((left, right) => left - right);
    const maxMs = sorted.at(-1) ?? 0;
    return {
      _tag: 'Timing',
      budgetMs: input.budgetMs,
      errors,
      maxMs,
      p50Ms: percentile(sorted, 0.5),
      phase: input.phase,
      samples: input.samples,
      step: input.step,
      withinBudget: errors === 0 && input.samples > 0 && maxMs <= input.budgetMs,
    } satisfies HarnessOutcome;
  });
