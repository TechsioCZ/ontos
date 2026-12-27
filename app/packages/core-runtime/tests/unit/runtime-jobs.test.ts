import { ConfigProvider, Effect, Exit, Metric } from 'effect';
import { expect, it } from 'effect-rstest';

import { observeRuntimeJob } from '../../src/observability/runtime-jobs.ts';
import type { RuntimeJobSample } from '../../src/observability/runtime-jobs.ts';

it.effect('records completion and typed failure without changing either result', () =>
  Effect.gen(function* observedJob() {
    const samples: RuntimeJobSample[] = [];
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        globalThis.ontosRuntimeJobObserver = (sample) => {
          samples.push(sample);
        };
      }),
      () =>
        Effect.sync(() => {
          Reflect.deleteProperty(globalThis, 'ontosRuntimeJobObserver');
        }),
    );
    expect(yield* Effect.succeed(42).pipe(observeRuntimeJob('outbox-poll', 'fixture-owner'))).toBe(42);
    expect(yield* Effect.fail('fixture-failure').pipe(observeRuntimeJob('outbox-poll'), Effect.exit)).toEqual(
      Exit.fail('fixture-failure'),
    );
    expect(samples).toHaveLength(2);
    // A broken local diagnostics sink cannot trigger a second execution or mask a job failure.
    Object.freeze(samples);
    expect(yield* Effect.succeed(7).pipe(observeRuntimeJob('email-dispatch'))).toBe(7);
    expect(yield* Effect.fail('fixture-failure').pipe(observeRuntimeJob('email-dispatch'), Effect.exit)).toEqual(
      Exit.fail('fixture-failure'),
    );
    expect(samples[0]).toMatchObject({ durationMs: 0, job: 'outbox-poll', owner: 'fixture-owner', thresholdMs: 200 });
  }).pipe(Effect.scoped),
);

it.effect('restricts process job metrics to known jobs and excludes arbitrary owner labels', () =>
  Effect.gen(function* observeKnownJobs() {
    yield* Effect.void.pipe(observeRuntimeJob('email-dispatch', 'private-owner'));
    yield* Effect.void.pipe(observeRuntimeJob('email-dispatch', 'another-owner'));
    yield* Effect.void.pipe(observeRuntimeJob('unregistered'));
    const attempts = (yield* Metric.snapshot).filter((metric) => metric.id === 'ontos.job.attempts');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.attributes).toEqual({
      'ontos.job': 'email-dispatch',
      'ontos.outcome': 'success',
      unit: '{attempt}',
    });
    expect(attempts[0]?.state).toMatchObject({ count: 2 });
  }).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ONTOS_MAPLE_ENDPOINT: 'https://example.invalid',
        ONTOS_MAPLE_INGEST_KEY: 'synthetic-key',
      }),
    ),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  ),
);
