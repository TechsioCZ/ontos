import { Array as Arr, Match, Option, Schema } from 'effect';

/*
 * The typed outcomes of the local end-to-end search harness. Every step ends in exactly one outcome; nothing is
 * retried behind the reader's back and nothing is reported as passed that did not run. A step that depends on an
 * owner entrypoint main does not publish yet ends in `CapabilityMissing`, naming the capability from
 * `capabilities.mts`, never in a silent skip.
 */

const text = Schema.String.check(Schema.isMinLength(1));

export const HarnessPhaseSchema = Schema.Literals(['environment', 'seed', 'access', 'staff-search', 'storefront']);
export type HarnessPhase = typeof HarnessPhaseSchema.Type;

const stepFields = { phase: HarnessPhaseSchema, step: text };

export const PassedOutcomeSchema = Schema.TaggedStruct('Passed', { ...stepFields, detail: Schema.String });
export const FailedOutcomeSchema = Schema.TaggedStruct('Failed', {
  ...stepFields,
  expected: Schema.String,
  observed: Schema.String,
});
/** The owner answered, and its answer was a refusal or a transport failure. */
export const OwnerRefusedOutcomeSchema = Schema.TaggedStruct('OwnerRefused', {
  ...stepFields,
  owner: text,
  reason: Schema.String,
});
/** The harness's candidate did not decode through the owner's own payload schema: nothing was sent. */
export const PayloadRefusedOutcomeSchema = Schema.TaggedStruct('PayloadRefused', {
  ...stepFields,
  issue: Schema.String,
  owner: text,
});
export const CapabilityMissingOutcomeSchema = Schema.TaggedStruct('CapabilityMissing', {
  ...stepFields,
  capability: text,
  owner: text,
});
/** The step needs the result of an earlier step that did not pass. */
export const BlockedOutcomeSchema = Schema.TaggedStruct('Blocked', { ...stepFields, blockedBy: text });
export const TimingOutcomeSchema = Schema.TaggedStruct('Timing', {
  ...stepFields,
  budgetMs: Schema.Int,
  errors: Schema.Int,
  maxMs: Schema.Number,
  p50Ms: Schema.Number,
  samples: Schema.Int,
  withinBudget: Schema.Boolean,
});

export const HarnessOutcomeSchema = Schema.Union([
  PassedOutcomeSchema,
  FailedOutcomeSchema,
  OwnerRefusedOutcomeSchema,
  PayloadRefusedOutcomeSchema,
  CapabilityMissingOutcomeSchema,
  BlockedOutcomeSchema,
  TimingOutcomeSchema,
]);
export type HarnessOutcome = typeof HarnessOutcomeSchema.Type;

/** The failure channel of one harness step; `toOutcome` turns it into the step's reported outcome. */
export class HarnessStepError extends Schema.TaggedError<HarnessStepError>()('HarnessStepError', {
  outcome: Schema.Union([
    FailedOutcomeSchema,
    OwnerRefusedOutcomeSchema,
    PayloadRefusedOutcomeSchema,
    CapabilityMissingOutcomeSchema,
    BlockedOutcomeSchema,
  ]),
}) {}

export const passed = (phase: HarnessPhase, step: string, detail = ''): HarnessOutcome => ({
  _tag: 'Passed',
  detail,
  phase,
  step,
});

export const stepFailed = (phase: HarnessPhase, step: string, expected: string, observed: string) =>
  new HarnessStepError({ outcome: { _tag: 'Failed', expected, observed, phase, step } });

export const ownerRefused = (phase: HarnessPhase, step: string, owner: string, reason: string) =>
  new HarnessStepError({ outcome: { _tag: 'OwnerRefused', owner, phase, reason, step } });

export const payloadRefused = (phase: HarnessPhase, step: string, owner: string, issue: string) =>
  new HarnessStepError({ outcome: { _tag: 'PayloadRefused', issue, owner, phase, step } });

export const capabilityMissing = (phase: HarnessPhase, step: string, owner: string, capability: string) =>
  new HarnessStepError({ outcome: { _tag: 'CapabilityMissing', capability, owner, phase, step } });

export const blocked = (phase: HarnessPhase, step: string, blockedBy: string) =>
  new HarnessStepError({ outcome: { _tag: 'Blocked', blockedBy, phase, step } });

/** The members an owner failure may carry: a Problem Details answer, a transport error or a schema error. */
const OwnerFailureSchema = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  reasons: Schema.optionalKey(Schema.Array(Schema.String)),
});

/** A readable reason of a failure an owner client produced, parsed rather than assumed. */
export const describeFailure = <Failure,>(failure: Failure): string =>
  Option.match(Schema.decodeUnknownOption(OwnerFailureSchema)(failure), {
    onNone: () => 'Failure',
    onSome: ({ _tag: tag = 'Failure', code, detail, message, reason, reasons = [] }) => {
      const explanation = [
        detail ?? reason ?? message ?? '',
        ...(code === undefined ? [] : [`[${code}]`]),
        ...(reasons.length === 0 ? [] : [`(${reasons.join(', ')})`]),
      ]
        .filter((part) => part.length > 0)
        .join(' ');
      return explanation.length === 0 ? tag : `${tag}: ${explanation}`;
    },
  });

/** The one-word verdict of an outcome in the run's table. */
export const HarnessVerdictSchema = Schema.Literals(['BLOCKED', 'FAIL', 'MISSING', 'PASS']);
export type HarnessVerdict = typeof HarnessVerdictSchema.Type;

export const verdictOf = (outcome: HarnessOutcome): HarnessVerdict =>
  Match.value(outcome).pipe(
    Match.tag('Passed', (): HarnessVerdict => 'PASS'),
    Match.tag('Timing', ({ withinBudget }): HarnessVerdict => (withinBudget ? 'PASS' : 'FAIL')),
    Match.tag('Blocked', (): HarnessVerdict => 'BLOCKED'),
    Match.tag('CapabilityMissing', (): HarnessVerdict => 'MISSING'),
    Match.orElse((): HarnessVerdict => 'FAIL'),
  );

/** What the table shows after the step: the evidence of a pass, or why it did not pass. */
const outcomeDetail = (outcome: HarnessOutcome): string =>
  Match.value(outcome).pipe(
    Match.tag('Passed', ({ detail }) => detail),
    Match.tag('Failed', ({ expected, observed }) => `expected ${expected}, observed ${observed}`),
    Match.tag('OwnerRefused', ({ owner, reason }) => `${owner} refused: ${reason}`),
    Match.tag('PayloadRefused', ({ issue, owner }) => `${owner} payload refused: ${issue}`),
    Match.tag('CapabilityMissing', ({ capability, owner }) => `${owner}: ${capability.split(':', 1).join('')}`),
    Match.tag('Blocked', ({ blockedBy }) => `needs ${blockedBy}`),
    Match.tag(
      'Timing',
      ({ budgetMs, errors, maxMs, p50Ms, samples }) =>
        `p50 ${String(Math.round(p50Ms))} ms, max ${String(Math.round(maxMs))} ms, budget ${String(budgetMs)} ms, ${String(errors)}/${String(samples)} errors`,
    ),
    Match.exhaustive,
  );

/** One line of the run's PASS/FAIL table: verdict, phase, step and its evidence, never wrapped. */
export const tableLine = (outcome: HarnessOutcome): string => {
  const detail = outcomeDetail(outcome).replaceAll(/\s+/gu, ' ').trim();
  const line = `${verdictOf(outcome).padEnd(7)} ${outcome.phase.padEnd(12)} ${outcome.step}`;
  return detail.length === 0 ? line : `${line} | ${detail}`;
};

export interface HarnessSummary {
  readonly byTag: Readonly<Record<HarnessOutcome['_tag'], number>>;
  readonly exitCode: 0 | 1;
}

/** Whether an outcome lets the run exit 0: a passed check or a timing within its budget. */
const isClean = (outcome: HarnessOutcome): boolean =>
  Match.value(outcome).pipe(
    Match.tag('Passed', () => true),
    Match.tag('Timing', ({ withinBudget }) => withinBudget),
    Match.orElse(() => false),
  );

/** Exit 0 only when every executed check passed and every timing met its budget. */
export const summarize = (outcomes: readonly HarnessOutcome[]): HarnessSummary => {
  const groups = Arr.groupBy(outcomes, ({ _tag }) => _tag);
  const count = (tag: HarnessOutcome['_tag']) => groups[tag]?.length ?? 0;
  return {
    byTag: {
      Blocked: count('Blocked'),
      CapabilityMissing: count('CapabilityMissing'),
      Failed: count('Failed'),
      OwnerRefused: count('OwnerRefused'),
      Passed: count('Passed'),
      PayloadRefused: count('PayloadRefused'),
      Timing: count('Timing'),
    },
    exitCode: outcomes.every(isClean) ? 0 : 1,
  };
};
