import { Console, Context, Effect, Layer, Ref, Schema } from 'effect';

import { CorrelationIdSchema } from './http.mts';

/*
 * The typed record of one DEV proof run. Every check ends in exactly one verdict with the real HTTP status it saw and
 * the response fields that prove it; every timed kind ends in one timing. Each is printed as one table line the moment
 * it is recorded and kept, in order, for the JSON report. Nothing is retried behind the reader's back: a poll is a
 * check of its own and says how many attempts and how long it took.
 */

export const ProofPhaseSchema = Schema.Literals([
  'config',
  'release',
  'sign-in',
  'access',
  'seed',
  'staff-search',
  'storefront',
  'timing',
  'configuration',
  'query-retention',
  'cleanup',
]);
export type ProofPhase = typeof ProofPhaseSchema.Type;

export const ProofVerdictSchema = Schema.Literals(['PASS', 'FAIL', 'MISSING', 'BLOCKED']);
export type ProofVerdict = typeof ProofVerdictSchema.Type;

export const ProofModeSchema = Schema.Literals(['dry-run', 'run']);
export type ProofMode = typeof ProofModeSchema.Type;

const FieldValueSchema = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]);
export type FieldValue = typeof FieldValueSchema.Type;
export type ProofFields = Readonly<Record<string, FieldValue>>;

export const ProofCheckSchema = Schema.Struct({
  /** What the check needed to see; present on every verdict other than PASS. */
  expected: Schema.optionalKey(Schema.String),
  fields: Schema.Record(Schema.String, FieldValueSchema),
  /** The HTTP status of the request that decided the check, when one was sent and answered. */
  httpStatus: Schema.optionalKey(Schema.Int),
  phase: ProofPhaseSchema,
  step: Schema.String.check(Schema.isMinLength(1)),
  verdict: ProofVerdictSchema,
});
export type ProofCheck = typeof ProofCheckSchema.Type;

export const TimingKindSchema = Schema.Literals([
  'staff.full',
  'staff.suggestions',
  'storefront.listing',
  'storefront.full',
  'storefront.suggestions',
  'storefront.filter',
]);
export type TimingKind = typeof TimingKindSchema.Type;

export const ProofTimingSchema = Schema.Struct({
  budgetMs: Schema.Int,
  /** Requests that failed HTTP, schema or result checks. */
  errors: Schema.Int,
  firstMs: Schema.optionalKey(Schema.Number),
  kind: TimingKindSchema,
  maxMs: Schema.optionalKey(Schema.Number),
  overBudget: Schema.Int,
  p50Ms: Schema.optionalKey(Schema.Number),
  p95Ms: Schema.optionalKey(Schema.Number),
  samples: Schema.Int,
  slowestCorrelationId: Schema.optionalKey(CorrelationIdSchema),
  /** Zero-based index of the earliest maximum in request order. */
  slowestIndex: Schema.optionalKey(Schema.Int),
  /** Phases of that same request, omitted if it never returned headers. */
  slowestPhases: Schema.optionalKey(Schema.Struct({ bodyReadMs: Schema.Number, headerWaitMs: Schema.Number })),
  subsequentMaxMs: Schema.optionalKey(Schema.Number),
  /** HTTP status → how many samples answered it (`transport` when no answer arrived). */
  statuses: Schema.Record(Schema.String, Schema.Int),
  verdict: ProofVerdictSchema,
});
export type ProofTiming = typeof ProofTimingSchema.Type;

export interface CheckEvidence {
  readonly expected?: string;
  readonly fields?: ProofFields;
  readonly httpStatus?: number;
}

export const check = (
  phase: ProofPhase,
  step: string,
  verdict: ProofVerdict,
  evidence: CheckEvidence = {},
): ProofCheck => {
  let proof: ProofCheck = { fields: evidence.fields ?? {}, phase, step, verdict };
  if (evidence.expected !== undefined && verdict !== 'PASS') {
    proof = { ...proof, expected: evidence.expected };
  }
  if (evidence.httpStatus !== undefined) {
    proof = { ...proof, httpStatus: evidence.httpStatus };
  }
  return proof;
};

const fieldText = (fields: ProofFields) =>
  Object.entries(fields)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(' ');

/** One table line: verdict, phase, step, HTTP status and the evidence, never wrapped. */
export const checkLine = (proof: ProofCheck): string => {
  const status = proof.httpStatus === undefined ? '' : `HTTP ${String(proof.httpStatus)}`;
  const expected = proof.expected === undefined ? '' : `expected ${proof.expected}`;
  const detail = [status, fieldText(proof.fields), expected].filter((part) => part.length > 0).join(' | ');
  const line = `${proof.verdict.padEnd(7)} ${proof.phase.padEnd(12)} ${proof.step}`;
  return (detail.length === 0 ? line : `${line} | ${detail}`).replaceAll(/[\r\n\t]+/gu, ' ').trimEnd();
};

const duration = (ms: number | undefined): string => (ms === undefined ? 'n/a' : `${String(ms)} ms`);

export const timingLine = (timing: ProofTiming): string =>
  `${timing.verdict.padEnd(7)} ${'timing'.padEnd(12)} ${timing.kind} (${String(timing.samples)} sequential) | ` +
  `p50 ${duration(timing.p50Ms)} p95 ${duration(timing.p95Ms)} max ${duration(timing.maxMs)} ` +
  `budget ${String(timing.budgetMs)} ms | first ${duration(timing.firstMs)} subsequent max ${duration(timing.subsequentMaxMs)} ` +
  `slowest index ${String(timing.slowestIndex ?? 'n/a')} over budget ${String(timing.overBudget)} | errors ${String(timing.errors)} | ` +
  `statuses ${fieldText(timing.statuses)}`;

export class ProofRecorder extends Context.Service<
  ProofRecorder,
  {
    readonly add: (proof: ProofCheck) => Effect.Effect<void>;
    readonly addTiming: (timing: ProofTiming) => Effect.Effect<void>;
    readonly checks: Effect.Effect<readonly ProofCheck[]>;
    readonly needOnDev: (need: string) => Effect.Effect<void>;
    readonly needsOnDev: Effect.Effect<readonly string[]>;
    readonly timings: Effect.Effect<readonly ProofTiming[]>;
  }
>()('SearchDevProofRecorder') {}

const makeProofRecorder = (format: (proof: ProofCheck, index: number) => string) =>
  Effect.gen(function* recorder() {
    const checks = yield* Ref.make<readonly ProofCheck[]>([]);
    const timings = yield* Ref.make<readonly ProofTiming[]>([]);
    const needs = yield* Ref.make<readonly string[]>([]);
    return {
      add: (proof: ProofCheck) =>
        Ref.updateAndGet(checks, (all) => [...all, proof]).pipe(
          Effect.flatMap((all) => Console.log(format(proof, all.length))),
        ),
      addTiming: (timing: ProofTiming) =>
        Console.log(timingLine(timing)).pipe(Effect.andThen(Ref.update(timings, (all) => [...all, timing]))),
      checks: Ref.get(checks),
      needOnDev: (need: string) => Ref.update(needs, (all) => (all.includes(need) ? all : [...all, need])),
      needsOnDev: Ref.get(needs),
      timings: Ref.get(timings),
    };
  });

export const proofRecorderLayer = (format: (proof: ProofCheck, index: number) => string) =>
  Layer.effect(ProofRecorder, makeProofRecorder(format));

export const ProofRecorderLive = proofRecorderLayer(checkLine);
export const proofRecorder = makeProofRecorder(checkLine);

export const record = (proof: ProofCheck) =>
  Effect.gen(function* recordCheck() {
    const recorder = yield* ProofRecorder;
    yield* recorder.add(proof);
  });

export const recordTiming = (timing: ProofTiming) =>
  Effect.gen(function* recordOneTiming() {
    const recorder = yield* ProofRecorder;
    yield* recorder.addTiming(timing);
  });

/** Something DEV lacks for a check to run; listed once in the report's `needsOnDev`. */
export const needOnDev = (need: string) =>
  Effect.gen(function* recordNeed() {
    const recorder = yield* ProofRecorder;
    yield* recorder.needOnDev(need);
  });

export const ProofRunIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SearchDevProofRunId'));
export type ProofRunId = typeof ProofRunIdSchema.Type;

const CountsSchema = Schema.Struct({ BLOCKED: Schema.Int, FAIL: Schema.Int, MISSING: Schema.Int, PASS: Schema.Int });
export type ProofCounts = typeof CountsSchema.Type;

export const ProofReportSchema = Schema.Struct({
  checks: Schema.Array(ProofCheckSchema),
  compositionRevision: Schema.optionalKey(Schema.String),
  counts: CountsSchema,
  edgeBuildMarker: Schema.optionalKey(Schema.String),
  edgeSha: Schema.optionalKey(Schema.String),
  exitCode: Schema.Literals([0, 1]),
  finishedAt: Schema.DateTimeUtcFromString,
  kind: Schema.Literal('ontos.search-dev-proof.report'),
  mode: ProofModeSchema,
  needsOnDev: Schema.Array(Schema.String),
  origins: Schema.optionalKey(Schema.Struct({ shell: Schema.String, storefrontApi: Schema.String })),
  releaseStatus: Schema.Literals(['not-run', 'refused', 'stable', 'inconclusive', 'changed']),
  runId: ProofRunIdSchema,
  runToken: Schema.String,
  schemaVersion: Schema.Literal(2),
  startedAt: Schema.DateTimeUtcFromString,
  timings: Schema.Array(ProofTimingSchema),
});
export type ProofReport = typeof ProofReportSchema.Type;

export const encodeReport = Schema.encodeEffect(Schema.fromJsonString(ProofReportSchema));

/**
 * A run exits 0 only when every check and timing passed. A dry run sends nothing, so it exits 0 when no check FAILed:
 * what DEV still lacks is MISSING and listed, not a failure of the configuration.
 */
export const exitCodeOf = (mode: ProofMode, verdicts: readonly ProofVerdict[]): 0 | 1 => {
  const clean =
    mode === 'dry-run'
      ? verdicts.every((verdict) => verdict !== 'FAIL')
      : verdicts.every((verdict) => verdict === 'PASS');
  return verdicts.length > 0 && clean ? 0 : 1;
};

export const countVerdicts = (verdicts: readonly ProofVerdict[]): ProofCounts => {
  const count = (verdict: ProofVerdict) => verdicts.filter((each) => each === verdict).length;
  return { BLOCKED: count('BLOCKED'), FAIL: count('FAIL'), MISSING: count('MISSING'), PASS: count('PASS') };
};
