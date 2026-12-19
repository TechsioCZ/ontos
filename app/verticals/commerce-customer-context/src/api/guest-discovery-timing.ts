import type { OperationalScope } from '@app/core-runtime';
import type { GuestStorefrontDiscoveryContextResponse } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { Clock, Context, Effect, Metric, Option, Ref, References, Schema } from 'effect';

/**
 * The phases of one Guest discovery admission, in the order the read reaches them:
 * - `transaction`: the read's owner transaction, from asking for it until it returned (pool wait, BEGIN, Core's
 *   fence, authority, scope and clock statements, the owner rule, the body and COMMIT). A second one opens only when
 *   Market names other sellers than the signed one; its time is added here and inside `resolve`.
 * - `transactionOpen`: the part of `transaction` before its body started (all of the above but the body and COMMIT).
 * - `policy`: the body's Current Market bootstrap policy statement.
 * - `registry`: the first Registry leg; `eligible`: the Market eligibility call after it.
 * - `resolve`: the Market resolution; `recheck`: the second Registry leg.
 */
const phases = ['transaction', 'transactionOpen', 'policy', 'registry', 'eligible', 'resolve', 'recheck'] as const;
type Phase = (typeof phases)[number];
type Timings = Partial<Record<Phase, bigint>>;
type Outcome = GuestStorefrontDiscoveryContextResponse['outcome'] | 'FAILED';

const correlationSchema = Schema.String.check(Schema.isUUID());
const currentTiming = Context.Reference<Option.Option<Ref.Ref<Timings>>>(
  '@app/commerce-customer-context/api/guest-discovery-timing',
  { defaultValue: Option.none },
);

/**
 * Ends one phase that started at `start` (a monotonic instant), for a phase whose end is reached inside other work:
 * the transaction's opening ends where its body starts. Nothing is recorded outside `withGuestDiscoveryTiming`.
 */
export const finishGuestDiscoveryPhase = Effect.fnUntraced(function* finishPhase(phase: Phase, start: bigint) {
  const timing = yield* currentTiming;
  if (Option.isNone(timing)) {
    return;
  }
  const end = yield* Clock.monotonicTimeNanos;
  yield* Ref.update(timing.value, (state) => {
    const previous = state[phase] ?? 0n;
    return { ...state, [phase]: previous < 0n || end < start ? -1n : previous + (end - start) };
  });
});

/** Measures one phase, also when it fails or is interrupted. */
export const timeGuestDiscoveryPhase = (phase: Phase) =>
  Effect.fnUntraced(function* measure<A, E, R>(work: Effect.Effect<A, E, R>) {
    const start = yield* Clock.monotonicTimeNanos;
    return yield* work.pipe(Effect.ensuring(finishGuestDiscoveryPhase(phase, start)));
  });

const measurements = (state: Timings, total: bigint) => {
  const durations: Partial<Record<`${Phase | 'total'}Millis`, number>> = {};
  for (const phase of ['total', ...phases] as const) {
    const nanos = phase === 'total' ? total : state[phase];
    if (nanos !== undefined && nanos >= 0n && nanos <= 60_000_000_000n) {
      durations[`${phase}Millis`] = Number(nanos / 1_000_000n);
    }
  }
  return durations;
};

/**
 * One private log line per admission: the request's correlation id, the outcome class and whole milliseconds per
 * reached phase. Never the input, the answer's content, a market, seller or storefront; the answer itself is
 * returned unchanged and carries no timing.
 */
export const withGuestDiscoveryTiming = (scope: OperationalScope) =>
  Effect.fnUntraced(function* observeAdmission<
    A extends { readonly result: GuestStorefrontDiscoveryContextResponse },
    E,
    R,
  >(admission: Effect.Effect<A, E, R>) {
    const { correlationId } = scope;
    if (!Schema.is(correlationSchema)(correlationId)) {
      return yield* admission;
    }
    const timing = yield* Ref.make<Timings>({});
    const outcome = yield* Ref.make<Outcome>('FAILED');
    const start = yield* Clock.monotonicTimeNanos;
    const record = Effect.gen(function* recordTiming() {
      const elapsed = (yield* Clock.monotonicTimeNanos) - start;
      const fields = measurements(yield* Ref.get(timing), elapsed);
      const annotations = { correlationId, outcome: yield* Ref.get(outcome), ...fields };
      const safe = Context.make(References.CurrentLogAnnotations, annotations).pipe(
        Context.add(References.CurrentLogSpans, []),
        Context.add(Metric.CurrentMetricAttributes, {}),
      );
      yield* Effect.logInfo('Customer Context guest discovery timing').pipe(Effect.provideContext(safe));
    });
    return yield* admission.pipe(
      Effect.tap((answer) => Ref.set(outcome, answer.result.outcome)),
      Effect.updateService(currentTiming, () => Option.some(timing)),
      Effect.ensuring(Effect.ignoreCause(record)),
    );
  });
