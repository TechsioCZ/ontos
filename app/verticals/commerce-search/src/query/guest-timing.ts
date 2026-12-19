import type { OperationalScope } from '@app/core-runtime';
import { Clock, Context, Effect, Metric, Option, Ref, References, Schema } from 'effect';
import { storefrontEdgeRelay } from '../services/guest-admission.ts';

const operationSchema = Schema.Literals(['listing', 'full', 'suggestions']);
const correlationSchema = Schema.String.check(Schema.isUUID(4), Schema.isLowercased());
const phases = [
  'admission',
  'generations',
  'guestContext',
  'lane',
  'memoWait',
  'publication',
  'page',
  'release',
  'links',
  'recheck',
] as const;
type Phase = (typeof phases)[number];
const counters = ['admissionCalls', 'pageCalls', 'releaseCalls'] as const;
type Counter = (typeof counters)[number];
const guestRefusals = [
  'ScopeFactsMissing',
  'FacetDictionaryReadFailed',
  'FacetDictionaryPublicationMoved',
  'FacetMappingUnavailable',
  'FacetDictionaryUnusable',
  'FacetRolesAmbiguous',
  'RangeUnitNotIndexed',
  'SelectedUnitNotIndexed',
  'AvailabilityFilterUnsupported',
  'AvailabilityCountUnsupported',
  'MetricCountUnsupported',
  'MerchandisingUnavailable',
  'RelevanceBrowseAdjusted',
  'AvailabilitySortUnsupported',
  'PriceSortUnbound',
  'GroupReaderMissing',
  'GroupReadFailed',
  'GroupHitOutsideScope',
  'GroupDisabledImplicitly',
  'ProductsDisabled',
] as const;
const guestRefusalSchema = Schema.Literals(guestRefusals);
export type GuestRefusal = typeof guestRefusalSchema.Type;
type Timings = Partial<Record<Phase, bigint>> & Readonly<Record<Counter, number>> & { readonly refusal?: GuestRefusal };
const currentTiming = Context.Reference<Option.Option<Ref.Ref<Timings>>>('@app/commerce-search/query/guest-timing', {
  defaultValue: Option.none,
});

const finishPhase = Effect.fnUntraced(function* finishPhase(timing: Ref.Ref<Timings>, phase: Phase, start: bigint) {
  const end = yield* Clock.monotonicTimeNanos;
  yield* Ref.update(timing, (state) => {
    const previous = state[phase] ?? 0n;
    return { ...state, [phase]: previous < 0n || end < start ? -1n : previous + (end - start) };
  });
});

/** Count each started admission, page or release, even on a failed or interrupted attempt. Sum before rounding across restarts. */
export const timeGuestPhase = (phase: Phase) =>
  Effect.fnUntraced(function* measure<A, E, R>(query: Effect.Effect<A, E, R>) {
    const timing = yield* currentTiming;
    if (Option.isNone(timing)) {
      return yield* query;
    }
    if (phase === 'admission' || phase === 'page' || phase === 'release') {
      const counter = `${phase}Calls` as const;
      yield* Ref.update(timing.value, (state) => ({ ...state, [counter]: state[counter] + 1 }));
    }
    const start = yield* Clock.monotonicTimeNanos;
    return yield* query.pipe(Effect.ensuring(finishPhase(timing.value, phase, start)));
  });

/**
 * Record the refusal that ended a timed Guest read. A tag names a refusal site and never carries request, Product,
 * value or Tenant data. Only the first refusal is kept; outside a timed read, or for a tag outside the closed list,
 * this changes nothing.
 */
export const noteGuestRefusal = Effect.fn('GuestRefusal.note')(function* noteGuestRefusal(tag: GuestRefusal) {
  const timing = yield* currentTiming;
  if (Option.isNone(timing) || !Schema.is(guestRefusalSchema)(tag)) {
    return;
  }
  yield* Ref.update(timing.value, (state) => (state.refusal === undefined ? { ...state, refusal: tag } : state));
});

const measurements = (state: Timings, total: bigint) => {
  const durations: Partial<Record<`${Phase | 'total'}Millis` | Counter, number>> = {};
  for (const phase of ['total', ...phases] as const) {
    const nanos = phase === 'total' ? total : state[phase];
    if (nanos !== undefined && nanos >= 0n && nanos <= 60_000_000_000n) {
      durations[`${phase}Millis`] = Number(nanos / 1_000_000n);
    }
  }
  // Diagnostic count only, not a limit on the serving path or its restart policy.
  for (const counter of counters) {
    if (state[counter] > 0 && state[counter] <= 255) {
      durations[counter] = state[counter];
    }
  }
  return state.refusal !== undefined && Schema.is(guestRefusalSchema)(state.refusal)
    ? { ...durations, refusal: state.refusal }
    : durations;
};

/** Only the verified storefront relay can supply the join key. Never inherit question data into this record. */
export const withGuestTiming = (scope: OperationalScope, operation: typeof operationSchema.Type) =>
  Effect.fnUntraced(function* observeGuest<A, E, R>(query: Effect.Effect<A, E, R>) {
    const { correlationId } = scope;
    if (
      !Schema.is(correlationSchema)(correlationId) ||
      !Schema.is(operationSchema)(operation) ||
      storefrontEdgeRelay(scope) === undefined
    ) {
      return yield* query;
    }
    const timing = yield* Ref.make<Timings>({ admissionCalls: 0, pageCalls: 0, releaseCalls: 0 });
    const start = yield* Clock.monotonicTimeNanos;
    const record = Effect.gen(function* recordTiming() {
      const elapsed = (yield* Clock.monotonicTimeNanos) - start;
      const fields = measurements(yield* Ref.get(timing), elapsed);
      const safe = Context.make(References.CurrentLogAnnotations, { correlationId, operation, ...fields }).pipe(
        Context.add(References.CurrentLogSpans, []),
        Context.add(Metric.CurrentMetricAttributes, {}),
      );
      yield* Effect.logInfo('Commerce Search guest timing').pipe(Effect.provideContext(safe));
    });
    return yield* query.pipe(
      Effect.updateService(currentTiming, () => Option.some(timing)),
      Effect.ensuring(Effect.ignoreCause(record)),
    );
  });
