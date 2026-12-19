import { Clock, Context, Effect, Exit, Match, Metric, Option, References, Schema, Tracer } from 'effect';

import type { OntosSearchFastRequest } from './fast-path.ts';

/*
 * The private timing diagnostic of staff search (issue #1599, H5): ONE log line per staff search and per staff
 * suggestion, written when the request ends, keyed by its correlation id and the Shell process id. It says whether the
 * caller's kept admission served (memo hit or miss, and why not), how long each phase took, and how many SQL round
 * trips and SpiceDB calls each phase made.
 *
 * The phases are the spans the code already opens (`PHASE_SPANS`): the request's spans are recorded by a tracer
 * that wraps the current one for the request only, so tracing exports exactly what it did without it. A SQL round
 * trip is a client span of the PostgreSQL client (a statement, BEGIN, COMMIT or ROLLBACK), a SpiceDB call a
 * `SpiceDB.*` client span; each counts in the nearest phase it ran in (`other` when none).
 *
 * The line carries only the correlation id (a canonical UUID, else none), the process id, fixed words and numbers:
 * never the query, a title, a name, an identifier of the caller or a SQL text. Nothing of it is ever in a response.
 */

export const STAFF_SEARCH_TIMING_MESSAGE = 'OntOS Search staff timing';

/** The phase names of the line; `other` holds work that ran outside every phase. */
export const StaffSearchPhaseSchema = Schema.Literals([
  'memoWait',
  'warm',
  'warmSettle',
  'cold',
  'fenceRead',
  'governedRead',
  'readAuthorization',
  'admissionTransaction',
  'admission',
  'moduleStates',
  'releasedPaths',
  'accessDecision',
  'decisionEvidence',
  'page',
  'suggestions',
  'readEvidence',
  'other',
]);
export type StaffSearchPhase = typeof StaffSearchPhaseSchema.Type;

/** Each phase with the span the code opens for it. */
export const PHASE_SPANS = [
  ['memoWait', 'OntosSearchFastPath.memoWait'],
  ['warm', 'OntosSearchFastPath.warm'],
  ['warmSettle', 'OntosSearchFastPath.warmSettle'],
  ['cold', 'OntosSearchFastPath.cold'],
  ['fenceRead', 'OntosSearchFastPath.fenceRead'],
  ['governedRead', 'ReadRuntime.runRead'],
  ['readAuthorization', 'ReadRuntime.authorizeThroughGate'],
  ['admissionTransaction', 'OntosSearch.admissionTransaction'],
  ['admission', 'OntosSearch.prepare'],
  ['moduleStates', 'OntosSearch.readableModules'],
  ['releasedPaths', 'OntosSearch.releasedPaths'],
  ['accessDecision', 'OntosSearch.decideUnits'],
  ['decisionEvidence', 'AccessDecisionGate.recordDecisions'],
  ['page', 'OntosSearch.page'],
  ['suggestions', 'OntosSearch.suggest'],
  ['readEvidence', 'ReadRunEvidence.settle'],
] as const satisfies readonly (readonly [StaffSearchPhase, string])[];
const phaseOfSpan = new Map<string, StaffSearchPhase>(PHASE_SPANS.map(([phase, span]) => [span, phase]));

/**
 * Why a search did not answer from a kept admission: none was kept in this process (`absent`: its first search here,
 * one answered by the other process, or one dropped), the memo's end passed (`ended`), the access fence moved
 * (`moved`), a scope fence was not Ready (`notReady`), the governed opening refused the admitted composition
 * (`opening`), the fence could not be observed (`unavailable`), the evidence could not be written (`evidence`), or the
 * warm answer failed otherwise (`failed`).
 */
export const StaffSearchMissReasonSchema = Schema.Literals([
  'absent',
  'ended',
  'evidence',
  'failed',
  'moved',
  'notReady',
  'opening',
  'unavailable',
]);
export type StaffSearchMissReason = typeof StaffSearchMissReasonSchema.Type;

/**
 * What a cold search left for the next one: its admission was kept (`kept`), or not because the fence before it could
 * not be read (`fenceUnavailable`) or was not Ready (`fenceNotReady`), the read decided another company than the
 * session saved (`otherCompany`), a newer cold search of the caller replaced it (`superseded`), or the read decided no
 * caller admission at all (`notDecided`: a blank query, a refusal or a failure).
 */
export const StaffSearchMemoKeptSchema = Schema.Literals([
  'fenceNotReady',
  'fenceUnavailable',
  'kept',
  'notDecided',
  'otherCompany',
  'superseded',
]);
export type StaffSearchMemoKept = typeof StaffSearchMemoKeptSchema.Type;

export const StaffSearchOperationSchema = Schema.Literals(['full', 'suggestions']);
export type StaffSearchOperation = typeof StaffSearchOperationSchema.Type;
export const StaffSearchMemoSchema = Schema.Literals(['hit', 'miss']);
export type StaffSearchMemo = typeof StaffSearchMemoSchema.Type;
export const StaffSearchOutcomeSchema = Schema.Literals(['answered', 'failed']);
type StaffSearchOutcome = typeof StaffSearchOutcomeSchema.Type;

/** Every number the line may carry, by name: a closed set. */
type MeasurementKey =
  | `${StaffSearchPhase}CommitMillis`
  | `${StaffSearchPhase}Millis`
  | `${StaffSearchPhase}SpicedbCalls`
  | `${StaffSearchPhase}SqlTrips`
  | 'pid'
  | 'spicedbCalls'
  | 'spicedbMillis'
  | 'sqlConnects'
  | 'sqlMillis'
  | 'sqlSlowestMillis'
  | 'sqlTransactions'
  | 'sqlTrips'
  | 'totalMillis';
type Measurements = Partial<Record<MeasurementKey, number>>;

/** The line of a staff search, but for its correlation: fixed words and numbers only. */
type StaffSearchTimingLine = Measurements &
  Partial<{
    memo: StaffSearchMemo;
    memoKept: StaffSearchMemoKept;
    missReason: StaffSearchMissReason;
    operation: StaffSearchOperation;
    outcome: StaffSearchOutcome;
    spanOverflow: boolean;
    sqlSlowestPhase: StaffSearchPhase;
  }>;

interface Notes {
  memo?: StaffSearchMemo;
  memoKept?: StaffSearchMemoKept;
  missReason?: StaffSearchMissReason;
}

interface Recording {
  readonly notes: Notes;
  overflow: boolean;
  readonly spans: Tracer.Span[];
}

/** Spans kept per request at most; beyond it the line says `spanOverflow` and its counts are lower bounds. */
const MAX_SPANS = 10_000;
const MAX_NANOS = 60_000_000_000n;
const MAX_COUNT = 10_000n;
const MAX_ANCESTORS = 256;

const currentRecording = Context.Reference<Option.Option<Recording>>(
  '@app/shell-super-app/api/ontos-search/staff-timing/CurrentRecording',
  { defaultValue: Option.none },
);

const applyNotes = (kept: Notes, notes: Notes) => {
  if (kept.memo === undefined && notes.memo !== undefined) {
    kept.memo = notes.memo;
    if (notes.missReason !== undefined) {
      kept.missReason = notes.missReason;
    }
  }
  if (notes.memoKept !== undefined) {
    kept.memoKept = notes.memoKept;
  }
};

/** Notes the memo outcome of the current staff search; the first `memo` noted stands, so a retry cannot rewrite it. */
export const noteStaffSearch = (notes: Notes): Effect.Effect<void> =>
  currentRecording.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (recording) => Effect.sync(() => applyNotes(recording.notes, notes)),
      }),
    ),
  );

/** The current tracer, with every span this request opens also kept for its line. */
const recordingTracer = (parent: Tracer.Tracer, recording: Recording): Tracer.Tracer =>
  Tracer.make({
    context: parent.context,
    span(options) {
      const span = parent.span(options);
      if (recording.spans.length < MAX_SPANS) {
        recording.spans.push(span);
      } else {
        recording.overflow = true;
      }
      return span;
    },
  });

const durationOf = (span: Tracer.Span): Option.Option<bigint> =>
  Match.value(span.status).pipe(
    Match.tag('Ended', ({ endTime, startTime }) =>
      endTime >= startTime ? Option.some(endTime - startTime) : Option.none<bigint>(),
    ),
    Match.orElse(() => Option.none<bigint>()),
  );

const parentOf = (span: Tracer.AnySpan): Option.Option<Tracer.AnySpan> =>
  Match.value(span).pipe(
    Match.tag('Span', ({ parent }) => parent),
    Match.orElse(() => Option.none<Tracer.AnySpan>()),
  );

const isPostgres = (span: Tracer.Span): boolean => span.attributes.get('db.system.name') === 'postgresql';

/** A statement or a transaction control the PostgreSQL client sent: one round trip each. */
const isSqlRoundTrip = (span: Tracer.Span): boolean =>
  span.kind === 'client' &&
  isPostgres(span) &&
  (span.attributes.has('db.query.text') || span.attributes.has('db.operation.name'));

const isSpiceDbCall = (span: Tracer.Span): boolean => span.kind === 'client' && span.name.startsWith('SpiceDB.');

const millisOf = (nanos: bigint): Option.Option<number> =>
  nanos >= 0n && nanos <= MAX_NANOS ? Option.some(Number(nanos / 1_000_000n)) : Option.none();

/** Running sums of one request's spans: nanoseconds and counts by measurement. */
class Tally {
  readonly counts = new Map<MeasurementKey, bigint>();
  readonly nanos = new Map<MeasurementKey, bigint>();
  slowest: Option.Option<{ readonly nanos: bigint; readonly phase: StaffSearchPhase }> = Option.none();

  count(key: MeasurementKey) {
    this.counts.set(key, (this.counts.get(key) ?? 0n) + 1n);
  }

  time(key: MeasurementKey, duration: Option.Option<bigint>) {
    if (Option.isSome(duration)) {
      this.nanos.set(key, (this.nanos.get(key) ?? 0n) + duration.value);
    }
  }

  roundTrip(span: Tracer.Span, phase: StaffSearchPhase, duration: Option.Option<bigint>) {
    this.count('sqlTrips');
    this.count(`${phase}SqlTrips`);
    this.time('sqlMillis', duration);
    if (span.attributes.get('db.operation.name') === 'COMMIT') {
      this.time(`${phase}CommitMillis`, duration);
    }
    if (Option.isSome(duration) && (Option.isNone(this.slowest) || duration.value > this.slowest.value.nanos)) {
      this.slowest = Option.some({ nanos: duration.value, phase });
    }
  }

  spiceDbCall(phase: StaffSearchPhase, duration: Option.Option<bigint>) {
    this.count('spicedbCalls');
    this.count(`${phase}SpicedbCalls`);
    this.time('spicedbMillis', duration);
  }

  measurements(): StaffSearchTimingLine {
    const measured: StaffSearchTimingLine = {};
    for (const [key, value] of this.nanos) {
      if (Option.isSome(millisOf(value))) {
        measured[key] = Number(value / 1_000_000n);
      }
    }
    for (const [key, value] of this.counts) {
      if (value <= MAX_COUNT) {
        measured[key] = Number(value);
      }
    }
    if (Option.isSome(this.slowest) && Option.isSome(millisOf(this.slowest.value.nanos))) {
      measured.sqlSlowestMillis = Number(this.slowest.value.nanos / 1_000_000n);
      measured.sqlSlowestPhase = this.slowest.value.phase;
    }
    return measured;
  }
}

/** The measured fields of one request's spans; only phases it reached appear. */
export const staffSearchMeasurements = (spans: readonly Tracer.Span[]) => {
  const phases = new Map<Tracer.AnySpan, StaffSearchPhase>();
  for (const span of spans) {
    const phase = phaseOfSpan.get(span.name);
    if (phase !== undefined) {
      phases.set(span, phase);
    }
  }
  const nearestPhase = (span: Tracer.Span): StaffSearchPhase => {
    let { parent } = span;
    for (let depth = 0; depth < MAX_ANCESTORS && Option.isSome(parent); depth += 1) {
      const phase = phases.get(parent.value);
      if (phase !== undefined) {
        return phase;
      }
      parent = parentOf(parent.value);
    }
    return 'other';
  };
  const tally = new Tally();
  for (const span of spans) {
    const duration = durationOf(span);
    const phase = phases.get(span);
    if (phase !== undefined) {
      tally.time(`${phase}Millis`, duration);
    }
    if (isSqlRoundTrip(span)) {
      tally.roundTrip(span, nearestPhase(span), duration);
    } else if (span.name === 'sql.transaction') {
      tally.count('sqlTransactions');
    } else if (span.name === 'db.connect' && isPostgres(span)) {
      tally.count('sqlConnects');
    } else if (isSpiceDbCall(span)) {
      tally.spiceDbCall(nearestPhase(span), duration);
    }
  }
  return tally.measurements();
};

const isCorrelationId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));

const lineOf = (
  operation: StaffSearchOperation,
  recording: Recording,
  outcome: StaffSearchOutcome,
  totalNanos: bigint,
): StaffSearchTimingLine => {
  const line = staffSearchMeasurements(recording.spans);
  const { memo, memoKept, missReason } = recording.notes;
  if (Option.isSome(millisOf(totalNanos))) {
    line.totalMillis = Number(totalNanos / 1_000_000n);
  }
  if (memo !== undefined) {
    line.memo = memo;
  }
  if (memoKept !== undefined) {
    line.memoKept = memoKept;
  }
  if (missReason !== undefined) {
    line.missReason = missReason;
  }
  if (recording.overflow) {
    line.spanOverflow = true;
  }
  line.operation = operation;
  line.outcome = outcome;
  line.pid = process.pid;
  return line;
};

/**
 * Times one staff search or suggestion of `request` and writes its line when it ends, whatever its outcome; the
 * request's correlation keys the line only when it is a canonical UUID. Writing the line can never change the answer
 * or the failure.
 */
export const withStaffSearchTiming = (
  request: Pick<OntosSearchFastRequest, 'correlationId'>,
  operation: StaffSearchOperation,
) =>
  Effect.fnUntraced(function* observeStaffSearch<A, E, R>(search: Effect.Effect<A, E, R>) {
    const recording: Recording = { notes: {}, overflow: false, spans: [] };
    const tracer = recordingTracer(yield* Tracer.Tracer, recording);
    const started = yield* Clock.monotonicTimeNanos;
    const record = (exit: Exit.Exit<A, E>) =>
      Clock.monotonicTimeNanos.pipe(
        Effect.flatMap((ended) => {
          const line = lineOf(operation, recording, Exit.isSuccess(exit) ? 'answered' : 'failed', ended - started);
          const correlation = request.correlationId;
          // Only this record: no ambient annotation, span or metric attribute of the request is inherited.
          const annotations = isCorrelationId(correlation) ? { ...line, correlationId: correlation } : line;
          const safe = Context.make(References.CurrentLogAnnotations, annotations).pipe(
            Context.add(References.CurrentLogSpans, []),
            Context.add(Metric.CurrentMetricAttributes, {}),
          );
          return Effect.logInfo(STAFF_SEARCH_TIMING_MESSAGE).pipe(Effect.provideContext(safe));
        }),
      );
    return yield* search.pipe(
      Effect.updateService(currentRecording, () => Option.some(recording)),
      Effect.withTracer(tracer),
      Effect.onExit((exit) => exit.pipe(record, Effect.ignoreCause)),
    );
  });
