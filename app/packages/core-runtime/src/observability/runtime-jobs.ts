import { Cause, Clock, Duration, Effect, Exit, Metric, Option, References, Schema } from 'effect';

import { telemetryConfig } from './telemetry-config.ts';

const RuntimeJob = Schema.Literals([
  'gateway-assertion-cleanup',
  'email-dispatch',
  'email-dispatch-trigger',
  'supervisor-child',
  'composition-publish',
  'composition-renewal',
  'release-access-verification',
  'access-fence-sweep',
]);
const isRuntimeJob = Schema.is(RuntimeJob);
const JobSchema = Schema.Literals([...RuntimeJob.literals, 'outbox-delivery', 'outbox-match', 'outbox-poll']);
const isJob = Schema.is(JobSchema);
type Job = typeof JobSchema.Type;

const JobResultSchema = Schema.Struct({
  batchSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 1_000_000, minimum: 0 }))),
  error: Schema.optionalKey(Schema.Literals(['decode', 'handler', 'defect'])),
  outcome: Schema.optionalKey(Schema.Literals(['success', 'retry', 'deferred', 'dead'])),
});
const isJobResult = Schema.is(JobResultSchema);

interface JobDetails<A> {
  readonly attempt?: number;
  readonly lagMs?: number | undefined;
  readonly result?: (value: A) => typeof JobResultSchema.Type;
}

const attempts = Metric.counter('ontos.job.attempts', {
  attributes: { unit: '{attempt}' },
  description: 'Completed job attempts by settlement outcome',
  incremental: true,
});
const duration = Metric.histogram('ontos.job.duration', {
  attributes: { unit: 's' },
  boundaries: Metric.boundariesFromIterable([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]),
  description: 'Job elapsed time including settlement',
});
const lag = Metric.histogram('ontos.job.lag', {
  attributes: { unit: 's' },
  boundaries: Metric.boundariesFromIterable([0.1, 0.5, 1, 2, 5, 10, 30, 60, 300, 1800, 3600, 86_400]),
  description: 'Age of the original outbox message at claim time',
});
const batch = Metric.histogram('ontos.job.batch_size', {
  attributes: { unit: '{message}' },
  boundaries: Metric.boundariesFromIterable([0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000]),
  description: 'Messages matched or deliveries claimed in a cycle',
});

const failureOutcome = (cause: Cause.Cause<unknown>) => {
  if (cause.reasons.some(Cause.isDieReason)) {
    return 'defect';
  }
  return Cause.hasInterruptsOnly(cause) ? 'interrupted' : 'failure';
};

const recordJob = Effect.fnUntraced(function* recordJob<A, E>(
  job: Job,
  start: bigint,
  details: JobDetails<A>,
  exit: Exit.Exit<A, E>,
) {
  const end = yield* Clock.monotonicTimeNanos;
  const durationMs = Math.max(0, Number(end - start) / 1_000_000);
  const settlement = Exit.isSuccess(exit) ? details.result?.(exit.value) : undefined;
  const result = isJobResult(settlement) ? settlement : undefined;
  const outcome = Exit.isFailure(exit) ? failureOutcome(exit.cause) : (result?.outcome ?? 'success');
  const error = Exit.isFailure(exit) ? outcome : result?.error;
  const dimensions = { 'ontos.job': job, 'ontos.outcome': outcome };
  const lagMs =
    details.lagMs === undefined || !Number.isFinite(details.lagMs)
      ? undefined
      : Math.min(31_536_000_000, Math.max(0, details.lagMs));
  const fields: typeof dimensions & {
    'ontos.duration_ms': number;
    'ontos.job.attempt'?: number;
    'ontos.job.batch_size'?: number;
    'ontos.job.error'?: string;
    'ontos.job.lag_ms'?: number;
    'ontos.schema.version': 1;
  } = {
    ...dimensions,
    'ontos.duration_ms': durationMs,
    'ontos.schema.version': 1,
  };
  if (details.attempt !== undefined) {
    fields['ontos.job.attempt'] = details.attempt;
  }
  if (error !== undefined) {
    fields['ontos.job.error'] = error;
  }
  if (lagMs !== undefined) {
    fields['ontos.job.lag_ms'] = lagMs;
  }
  if (result?.batchSize !== undefined) {
    fields['ontos.job.batch_size'] = result.batchSize;
  }
  yield* attempts.pipe(Metric.withAttributes(dimensions), Metric.update(1));
  yield* duration.pipe(Metric.withAttributes(dimensions), Metric.update(durationMs / 1000));
  if (lagMs !== undefined) {
    yield* lag.pipe(Metric.withAttributes({ 'ontos.job': job }), Metric.update(lagMs / 1000));
  }
  if (result?.batchSize !== undefined) {
    yield* batch.pipe(Metric.withAttributes({ 'ontos.job': job }), Metric.update(result.batchSize));
  }
  yield* Effect.annotateCurrentSpan(fields);
  yield* Effect.logInfo('ontos.job.completed').pipe(
    Effect.updateService(References.CurrentLogAnnotations, () => fields),
    Effect.updateService(References.CurrentLogSpans, () => []),
  );
});

/** Observe one execution, including interruption. A durable delivery has no trusted remote parent. */
export const observeJob = Effect.fnUntraced(function* observeJob<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  job: Job,
  details: JobDetails<A> = {},
) {
  if (!isJob(job) || Option.isNone(yield* telemetryConfig)) {
    return yield* effect;
  }
  const start = yield* Clock.monotonicTimeNanos;
  const observed = effect.pipe(
    Effect.onExit((exit) =>
      recordJob(job, start, details, exit).pipe(
        Effect.updateService(Metric.CurrentMetricAttributes, () => ({})),
        Effect.ignoreCause,
      ),
    ),
  );
  return yield* job === 'outbox-delivery'
    ? observed.pipe(Effect.withSpan('outbox.consume', { kind: 'consumer', root: true }))
    : observed.pipe(Effect.withSpan('worker.job', { root: true }));
});

/** Fixed infrastructure names and owner module keys only. Never pass request data here. */
export interface RuntimeJobSample {
  readonly durationMs: number;
  readonly finishedAt: number;
  readonly job: string;
  readonly owner: string | undefined;
  readonly startedAt: number;
  readonly thresholdMs: number;
}

declare global {
  /** Installed once by the process host, shared by independently bundled owner runtimes. */
  var ontosRuntimeJobObserver: ((sample: RuntimeJobSample) => void) | undefined;
}

/** Monotonic elapsed time, including failures and interruption, without changing the job's result. */
export const observeRuntimeJob = (job: string, owner?: string, thresholdMs = 200) =>
  Effect.fnUntraced(function* observeRuntimeSample<Value, Failure, Requirements>(
    effect: Effect.Effect<Value, Failure, Requirements>,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const monotonicStart = yield* Clock.monotonicTimeNanos;
    // Poll and match are instrumented before their typed failures are recovered.
    const observed = isRuntimeJob(job) ? observeJob(effect, job) : effect;
    return yield* observed.pipe(
      Effect.ensuring(
        Effect.gen(function* recordSample() {
          const finishedAt = yield* Clock.currentTimeMillis;
          const monotonicEnd = yield* Clock.monotonicTimeNanos;
          yield* Effect.sync(() => {
            globalThis.ontosRuntimeJobObserver?.({
              durationMs: Duration.toMillis(Duration.nanos(monotonicEnd - monotonicStart)),
              finishedAt,
              job,
              owner,
              startedAt,
              thresholdMs,
            });
          });
        }).pipe(Effect.ignoreCause),
      ),
    );
  });
