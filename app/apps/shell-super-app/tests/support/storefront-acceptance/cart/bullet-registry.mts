import { Option, Schema, Struct } from 'effect';

import { roleOf, stepVerdictOf, worstOf } from './cart-acceptance-level.mts';
import { BROWSER_SUITES, PartRoleSchema, PlanSchema, SuiteKeySchema, VerdictSchema } from './cart-acceptance-model.mts';
import type { PartResult, StepResult, SuiteKey, Verdict } from './cart-acceptance-model.mts';
import { FILE_FAILED } from './rstest-output.mts';

/*
 * The bullet registry of E29 Cart (#1906). One entry per acceptance bullet of the 45 issues of the tree: what the issue
 * says (a short quote or citation), the LEVEL the bullet needs, and the evidence that answers it: a step or journey of the
 * acceptance plan, a named owner test, the derivation from I1 to I4, or an approval posted on the issue. The runner
 * resolves each entry to one status. The acceptance rule of the product owner (2026-12-25): a passing test at the
 * strongest practical level accepts a bullet; where no test is possible, or the work is outside #1906 or needs
 * approvals or real access, the bullet is accepted BY OWNER RULE without a test, and says so. Nothing is green by a
 * mapping that is not there:
 *
 *   PASS                   its tests passed at this commit
 *   PASS_WITH_SUBSTITUTES  the same, and the evidence lists what was scripted (accepted, never shown as real)
 *   ACCEPTED_BY_RULE       the bullet declares `acceptedByRule` (rule, reason, owner/issue) and has no passing test
 *                          for the part the rule covers; listed apart in the table, never as proven
 *   FAIL                   a mapped test or step failed (hard blocker)
 *   NOT_RUN                a mapped test exists but did not run, did not match, was blocked or is of another commit
 *   MISSING                no test is mapped, a known gap stands, or an approval is not posted, and no rule is declared
 *
 *   OWNER_TEST         a test of the owner's own code and database; evidence is named tests
 *   COMPOSED_REAL      a composed run over real owners; its evidence names no substitute
 *   BROWSER_REAL       the browser of the reference Storefront over the composed world (H9a: the step verdict)
 *   APPROVAL_RECORDED  a decision or approval; PASS only with a posted comment in `approvals.json`
 */

export const LevelSchema = Schema.Literals(['OWNER_TEST', 'COMPOSED_REAL', 'BROWSER_REAL', 'APPROVAL_RECORDED']);
export type Level = typeof LevelSchema.Type;

export const BulletStatusSchema = Schema.Literals([
  'FAIL',
  'NOT_RUN',
  'MISSING',
  'ACCEPTED_BY_RULE',
  'PASS_WITH_SUBSTITUTES',
  'PASS',
]);
export type BulletStatus = typeof BulletStatusSchema.Type;
/** The strictest first. */
export const STATUS_ORDER: readonly BulletStatus[] = BulletStatusSchema.literals;
/** The statuses that accept a bullet: FAIL, NOT_RUN and MISSING are the hard blockers. */
export const ACCEPTED_STATUSES: readonly BulletStatus[] = ['ACCEPTED_BY_RULE', 'PASS_WITH_SUBSTITUTES', 'PASS'];
export const isAccepted = (status: BulletStatus): boolean => ACCEPTED_STATUSES.includes(status);

const Text = Schema.String.check(Schema.isNonEmpty());
const ScenarioKeys = Schema.Literals([
  'I1-GUEST',
  'I2-RETAIL-COUNTERPARTY',
  'I3-RECALCULATION',
  'I4-CONCURRENCY',
  'I5-INDEPENDENCE',
]);

const EvidenceRefSchema = Schema.Union([
  /** A step of the plan, by the start of its title; the verdict is that of the composed run at step level. */
  Schema.Struct({ kind: Schema.Literal('step'), scenario: ScenarioKeys, step: Text }),
  /** A browser journey of the plan, by id: the verdict of the parts that name it. */
  Schema.Struct({ id: Text, kind: Schema.Literal('journey') }),
  /** An owner test, by file and a substring of its title (`*`: every test of the file). */
  Schema.Struct({
    file: Text,
    kind: Schema.Literal('tests'),
    name: Text,
    suite: SuiteKeySchema,
    /** What was scripted instead of a real owner; a composed test that names one is no composed proof. */
    substitutes: Schema.optionalKey(Schema.Array(Text)),
  }),
  /** Every step of other scenarios is a PASS (the first step of I5). */
  Schema.Struct({ kind: Schema.Literal('derived'), scenarios: Schema.NonEmptyArray(ScenarioKeys) }),
  /** A decision or approval of `approvals.json`. */
  Schema.Struct({ approval: Text, kind: Schema.Literal('approval') }),
]);
export type EvidenceRef = typeof EvidenceRefSchema.Type;

/**
 * Why a part of a bullet is unmet, so that the remaining work can be told apart:
 *   REAL_TEST_MISSING    nothing tests it yet; the owner named writes the test
 *   OWNER_DECISION       a decision or approval of the product owner or an owner is owed, not a test
 *   UPSTREAM_OTHER_EPIC  another epic or issue has to deliver the thing first
 *   ASSERTION_TOO_WEAK   a test exists, but at a lower level or with an assertion too weak to answer the bullet
 */
export const GapClassSchema = Schema.Literals([
  'REAL_TEST_MISSING',
  'OWNER_DECISION',
  'UPSTREAM_OTHER_EPIC',
  'ASSERTION_TOO_WEAK',
]);

const GapSchema = Schema.Struct({
  class: GapClassSchema,
  issue: Schema.Number,
  /** Who owes the missing part. */
  owner: Text,
  /** What is not covered, as a statement of the bullet. */
  text: Text,
});
export type Gap = typeof GapSchema.Type;

/**
 * Why a bullet is accepted without a test (owner rule of 2026-12-25):
 *   NO_TEST_POSSIBLE                         no test can show it at any practical level
 *   OUT_OF_SCOPE_OWNER                       the work is outside #1906 and owned by the named owner or epic
 *   APPROVAL_NOT_REQUIRED_BY_OWNER_RULE      an approval (H1 to H8) the product owner does not require for acceptance
 *   REAL_ACCESS_NOT_AVAILABLE                it needs a real provider or real access that is not to be asked for
 */
export const AcceptanceRuleSchema = Schema.Literals([
  'NO_TEST_POSSIBLE',
  'OUT_OF_SCOPE_OWNER',
  'APPROVAL_NOT_REQUIRED_BY_OWNER_RULE',
  'REAL_ACCESS_NOT_AVAILABLE',
]);

const AcceptedByRuleSchema = Schema.Struct({
  /** The issue of the other owner or epic, when one is named. */
  issue: Schema.optionalKey(Schema.Number),
  /** The other owner or epic that carries the work (required by OUT_OF_SCOPE_OWNER). */
  owner: Schema.optionalKey(Text),
  /** Why the rule applies to this bullet, plainly: what is not tested and why. */
  reason: Text,
  rule: AcceptanceRuleSchema,
});
export type AcceptedByRule = typeof AcceptedByRuleSchema.Type;

export const BulletSchema = Schema.Struct({
  /** The owner-rule declaration; it accepts the bullet only where no passing test does, and a FAIL it never takes away. */
  acceptedByRule: Schema.optionalKey(AcceptedByRuleSchema),
  evidence: Schema.Array(EvidenceRefSchema),
  /**
   * What the evidence does not cover of the bullet: a known unmet part. A bullet with a gap is never a PASS; a gap that
   * only said that its evidence could not be expressed is not a gap and has no place here.
   */
  gaps: Schema.Array(GapSchema),
  id: Text,
  issue: Schema.Number,
  level: LevelSchema,
  /** A short quote or citation of the issue: where the bullet stands in it. */
  quote: Text,
  source: Schema.Literals(['BODY', 'GOLD_H', 'PO', 'AUDIT3', 'APPROVAL']),
});
export type Bullet = typeof BulletSchema.Type;

/** A command of the final proof, as data: the script runs them in this order and nothing else. */
export const CommandSchema = Schema.Struct({
  args: Schema.Array(Text),
  command: Text,
  cwd: Text,
  env: Schema.optionalKey(Schema.Record(Text, Text)),
  id: Text,
  note: Text,
  phase: Schema.Literals(['generate', 'build', 'owner', 'composed', 'browser', 'acceptance']),
  /** Whether SpiceDB is restarted before the command (a composed suite: its in-memory store grows with every run). */
  restartSpicedb: Schema.optionalKey(Schema.Boolean),
  /** The suite of a command that runs one suite's files; its command and args are those `suiteInvocation` derives. */
  suite: Schema.optionalKey(SuiteKeySchema),
  /** Every test file this command executes: each mapped file of the registry is in exactly one command. */
  tests: Schema.Array(Schema.Struct({ file: Text, suite: SuiteKeySchema })),
});
export type Command = typeof CommandSchema.Type;

export const RegistrySchema = Schema.Struct({
  bullets: Schema.NonEmptyArray(BulletSchema),
  commands: Schema.Array(CommandSchema),
  issues: Schema.NonEmptyArray(Schema.Struct({ issue: Schema.Number, title: Text })),
  schema: Schema.Literal(1),
});
export type Registry = typeof RegistrySchema.Type;

export const ApprovalsSchema = Schema.Struct({
  posted: Schema.Array(
    Schema.Struct({
      approval: Text,
      /** The posted comment, which the approval stands on. */
      comment: Schema.String.check(
        Schema.isPattern(/^https:\/\/github\.com\/TechsioCZ\/ontos\/(?:issues|pull)\/\d+#issuecomment-\d+$/u),
      ),
    }),
  ),
  required: Schema.Array(
    Schema.Struct({ approval: Text, issues: Schema.Array(Schema.Number), question: Text, who: Text }),
  ),
  schema: Schema.Literal(1),
});
export type Approvals = typeof ApprovalsSchema.Type;

/** The kinds of evidence that can answer a level. */
const ALLOWED = new Map([
  ['APPROVAL_RECORDED', new Set(['approval'])],
  ['BROWSER_REAL', new Set(['step', 'journey', 'derived'])],
  ['COMPOSED_REAL', new Set(['step', 'journey', 'derived', 'tests'])],
  ['OWNER_TEST', new Set(['tests'])],
]);

export const decodeRegistry = Schema.decodeUnknownSync(Schema.fromJsonString(RegistrySchema));

/** One overlay file of `bullet-registry.d`: its file name (the order) and its text. */
export interface OverlayFile {
  readonly name: string;
  readonly text: string;
}

/** The fields an overlay may replace: any field of a bullet, each optional. */
const OverlayFieldsSchema = BulletSchema.mapFields(Struct.map(Schema.optionalKey));
const decodeOverlay = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, OverlayFieldsSchema)),
);

/**
 * The registry of `bullet-registry.json` with the overlays of `bullet-registry.d/*.json` applied, in the order of the
 * sorted file names. An overlay is an object keyed by bullet id; its fields replace those fields of the bullet. An
 * overlay for an unknown id, one that changes an id, and two overlays of one bullet are errors; each field is decoded
 * by the schema of the bullet, so an overlay is validated like the bullet itself.
 */
export const decodeRegistryWithOverlays = (baseText: string, overlays: readonly OverlayFile[]): Registry => {
  const base = decodeRegistry(baseText);
  const merged = new Map<string, Bullet>(base.bullets.map((bullet) => [bullet.id, bullet]));
  const touchedBy = new Map<string, string>();
  const problems: string[] = [];
  for (const { name, text } of overlays.toSorted((left, right) => left.name.localeCompare(right.name, 'en'))) {
    const parsed = Option.liftThrowable(decodeOverlay)(text);
    if (Option.isNone(parsed)) {
      problems.push(`${name}: not valid JSON of an object keyed by bullet id, with fields of a bullet`);
    }
    for (const [id, fields] of Object.entries(Option.getOrElse(parsed, () => ({})))) {
      const current = merged.get(id);
      if (current === undefined) {
        problems.push(`${name}: bullet ${id} is not in the registry`);
      } else if (fields.id !== undefined && fields.id !== id) {
        problems.push(`${name}: ${id} may not change its id`);
      } else if (touchedBy.has(id)) {
        problems.push(`${name}: bullet ${id} is already overlaid by ${touchedBy.get(id)}`);
      } else {
        touchedBy.set(id, name);
        merged.set(id, { ...current, ...fields });
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`The bullet registry overlays are not sound:\n- ${problems.join('\n- ')}`);
  }
  const settled = (bullet: Bullet) => merged.get(bullet.id) ?? bullet;
  const [first, ...rest] = base.bullets;
  return { ...base, bullets: [settled(first), ...rest.map(settled)] };
};

export const decodeApprovals = Schema.decodeUnknownSync(Schema.fromJsonString(ApprovalsSchema));

const Plan = PlanSchema;
type PlanType = typeof Plan.Type;

const keyOf = (suite: SuiteKey, file: string) => `${suite}:${file}`;

/** The test files the plan runner executes: those of the parts of the plan, and the browser suites. */
export const planRunnerTests = (plan: PlanType): readonly { readonly file: string; readonly suite: SuiteKey }[] => {
  const named = plan.scenarios.flatMap(({ steps }) =>
    steps.flatMap(({ parts }) => parts.flatMap((part) => (part.kind === 'tests' ? part.tests : []))),
  );
  const all = [
    ...named.map(({ file, suite }) => ({ file, suite })),
    ...BROWSER_SUITES.map(({ file }) => ({ file, suite: 'composed-world' as const })),
  ];
  return [...new Map(all.map((one) => [keyOf(one.suite, one.file), one])).values()];
};

/**
 * Whether the commands of the registry are the steps of one proof: every test file the evidence names runs in exactly
 * one step, a step of one suite is the command its suite derives, and the plan runner runs the files of the plan.
 */
const planStepProblems = (registry: Registry, plan: PlanType): readonly string[] => {
  const problems: string[] = [];
  const stepsOf = new Map<string, string[]>();
  for (const command of registry.commands) {
    for (const { file, suite } of command.tests) {
      stepsOf.set(keyOf(suite, file), [...(stepsOf.get(keyOf(suite, file)) ?? []), command.id]);
    }
    if (command.suite !== undefined) {
      const suites = new Set(command.tests.map(({ suite }) => suite));
      if (suites.size !== 1 || !suites.has(command.suite)) {
        problems.push(`${command.id}: runs files of ${[...suites].join(', ')}, not of its suite ${command.suite}`);
      }
    }
  }
  const mapped = new Set(
    registry.bullets.flatMap((bullet) =>
      bullet.evidence.flatMap((ref) => (ref.kind === 'tests' ? [keyOf(ref.suite, ref.file)] : [])),
    ),
  );
  for (const key of mapped) {
    const steps = stepsOf.get(key) ?? [];
    if (steps.length !== 1) {
      problems.push(`${key}: mapped by a bullet and executed by ${steps.length} steps (${steps.join(', ')})`);
    }
  }
  for (const [key, steps] of stepsOf) {
    if (steps.length > 1) {
      problems.push(`${key}: executed by ${steps.length} steps (${steps.join(', ')})`);
    }
  }
  const runner = registry.commands.find(({ phase, suite }) => phase === 'acceptance' && suite === undefined);
  if (runner !== undefined) {
    const planned = new Set(planRunnerTests(plan).map(({ file, suite }) => keyOf(suite, file)));
    const listed = new Set(runner.tests.map(({ file, suite }) => keyOf(suite, file)));
    for (const key of planned) {
      if (!listed.has(key)) {
        problems.push(`${runner.id}: the plan runs ${key}, which the step does not list`);
      }
    }
    for (const key of listed) {
      if (!planned.has(key)) {
        problems.push(`${runner.id}: lists ${key}, which the plan does not run`);
      }
    }
  }
  return problems;
};

/** What is wrong with the owner-rule declaration of a bullet, beyond the schema. */
const ruleProblems = (bullet: Bullet): readonly string[] => {
  const declared = bullet.acceptedByRule;
  const problems: string[] = [];
  if (declared?.rule === 'OUT_OF_SCOPE_OWNER' && declared.owner === undefined) {
    problems.push(`${bullet.id}: OUT_OF_SCOPE_OWNER names no owner`);
  }
  if (
    declared?.rule === 'APPROVAL_NOT_REQUIRED_BY_OWNER_RULE' &&
    bullet.evidence.every(({ kind }) => kind !== 'approval')
  ) {
    problems.push(`${bullet.id}: APPROVAL_NOT_REQUIRED_BY_OWNER_RULE on a bullet that names no approval`);
  }
  return problems;
};

/** Why a registry cannot be used, found before any run; empty when it is sound against the plan and the approvals. */
export const registryProblems = (registry: Registry, plan: PlanType, approvals: Approvals): readonly string[] => {
  const problems: string[] = [];
  const ids = new Set<string>();
  const issues = new Set(registry.issues.map(({ issue }) => issue));
  const approvalIds = new Set(approvals.required.map(({ approval }) => approval));
  const journeys = new Set(
    plan.scenarios.flatMap(({ steps }) =>
      steps.flatMap(({ parts }) => parts.flatMap((part) => (part.kind === 'browser' ? [part.journey] : []))),
    ),
  );
  for (const bullet of registry.bullets) {
    if (ids.has(bullet.id)) {
      problems.push(`${bullet.id}: listed twice`);
    }
    ids.add(bullet.id);
    if (!issues.has(bullet.issue)) {
      problems.push(`${bullet.id}: issue #${bullet.issue} is not in the list of issues`);
    }
    for (const ref of bullet.evidence) {
      if (ALLOWED.get(bullet.level)?.has(ref.kind) !== true) {
        problems.push(`${bullet.id}: evidence of kind ${ref.kind} cannot answer level ${bullet.level}`);
      }
      if (ref.kind === 'step') {
        const matching = plan.scenarios
          .filter(({ key }) => key === ref.scenario)
          .flatMap(({ steps }) => steps.filter(({ step }) => step.startsWith(ref.step)));
        if (matching.length !== 1) {
          problems.push(`${bullet.id}: ${matching.length} steps of ${ref.scenario} start with “${ref.step}”`);
        }
      }
      if (ref.kind === 'journey' && !journeys.has(ref.id)) {
        problems.push(`${bullet.id}: journey ${ref.id} is in no step of the plan`);
      }
      if (ref.kind === 'approval' && !approvalIds.has(ref.approval)) {
        problems.push(`${bullet.id}: approval ${ref.approval} is not required by approvals.json`);
      }
    }
    problems.push(...ruleProblems(bullet));
    if (bullet.level === 'APPROVAL_RECORDED' && bullet.evidence.length === 0) {
      problems.push(`${bullet.id}: an approval bullet names no approval`);
    }
  }
  for (const { issue } of registry.issues) {
    if (!registry.bullets.some((bullet) => bullet.issue === issue)) {
      problems.push(`#${issue}: no bullet`);
    }
  }
  problems.push(...planStepProblems(registry, plan));
  return problems;
};

/** What the evidence of the run says, by scenario and by test file. */
export interface Observed {
  /** The scenario evidence by key, with the commit it was recorded at. */
  readonly scenarios: ReadonlyMap<string, { readonly sha: string; readonly steps: readonly StepResult[] }>;
  /** Test titles with their results, by `<suite>:<file>` (a bare file name is read as the evidence of an older run). */
  readonly tests: ReadonlyMap<string, ReadonlyMap<string, 'FAIL' | 'PASS'>>;
  /** The commit the test results were recorded at, when they come from a results file. */
  readonly testsSha?: string | undefined;
}

export interface BulletResult {
  readonly bullet: Bullet;
  /** What keeps the bullet from being accepted, when it is not; the cause of its worst part. */
  readonly cause?: Cause;
  readonly reasons: readonly string[];
  /** The evidence the status stands on was recorded at another commit than the one asked for. */
  readonly stale: boolean;
  readonly status: BulletStatus;
}

/** What stops a bullet: the count of these is what a lane reads to see what is left. */
export const CauseSchema = Schema.Literals([
  'TEST_FAILED',
  'STEP_FAILED',
  'TEST_NOT_RUN',
  'STEP_NOT_RUN',
  'BLOCKED_UPSTREAM',
  'STALE_EVIDENCE',
  'NO_EVIDENCE_MAPPED',
  'KNOWN_GAP',
  'APPROVAL_NOT_POSTED',
]);
export type Cause = typeof CauseSchema.Type;

interface Partial {
  readonly cause?: Cause;
  readonly reason: string;
  readonly stale?: boolean;
  readonly status: BulletStatus;
}

/** A step that ran with substitutes listed is accepted as such; a blocked or unrun step did not run. */
const fromVerdict = (verdict: Verdict): BulletStatus => {
  if (verdict === 'PASS' || verdict === 'FAIL') {
    return verdict;
  }
  return verdict === 'SUBSTITUTED' ? 'PASS_WITH_SUBSTITUTES' : 'NOT_RUN';
};

const optionalCause = (cause: Cause | null | undefined) => (cause === undefined || cause === null ? {} : { cause });

const causeOf = (status: BulletStatus, verdict: Verdict, what: 'STEP' | 'TEST'): Cause | undefined => {
  if (status === 'FAIL') {
    return `${what}_FAILED`;
  }
  if (status === 'NOT_RUN') {
    return verdict === 'BLOCKED_UPSTREAM' ? 'BLOCKED_UPSTREAM' : `${what}_NOT_RUN`;
  }
  return undefined;
};

const worstStatus = (statuses: readonly BulletStatus[]): BulletStatus =>
  STATUS_ORDER.find((one) => statuses.includes(one)) ?? 'NOT_RUN';

const stepsOf = (observed: Observed, scenario: string) => observed.scenarios.get(scenario);

const resolveStep = (observed: Observed, plan: PlanType, scenario: string, prefix: string, head: string): Partial => {
  const recorded = stepsOf(observed, scenario);
  if (recorded === undefined) {
    return { cause: 'STEP_NOT_RUN', reason: `no evidence of ${scenario}`, status: 'NOT_RUN' };
  }
  const found = recorded.steps.find(({ step }) => step.startsWith(prefix));
  const planned = plan.scenarios.find(({ key }) => key === scenario)?.steps.find(({ step }) => step.startsWith(prefix));
  if (found === undefined || planned === undefined) {
    return {
      cause: 'STEP_NOT_RUN',
      reason: `step “${prefix}” is not in the evidence of ${scenario}`,
      status: 'NOT_RUN',
    };
  }
  // The level model of today decides, whatever model wrote the evidence.
  // Every part of today's plan counts, found by its level text; a part the evidence does not hold did not run.
  const parts = planned.parts.map((spec): PartResult => {
    const stored = found.parts.find(({ level }) => level === spec.level);
    return stored === undefined
      ? {
          level: spec.level,
          observed: 'the evidence holds no such part',
          realServices: [],
          role: roleOf(spec),
          substitutes: [],
          verdict: 'NOT_RUN',
        }
      : { ...stored, role: roleOf(spec) };
  });
  const verdict = stepVerdictOf(parts);
  const status = fromVerdict(verdict);
  return {
    ...optionalCause(causeOf(status, verdict, 'STEP')),
    reason: `${scenario} / ${planned.step}: ${verdict}`,
    stale: recorded.sha !== head,
    status,
  };
};

const resolveJourney = (observed: Observed, plan: PlanType, id: string, head: string): Partial => {
  const places = plan.scenarios.flatMap(({ key, steps }) =>
    steps.flatMap(({ parts, step }) =>
      parts.flatMap((part) =>
        part.kind === 'browser' && part.journey === id ? [{ key, level: part.level, step }] : [],
      ),
    ),
  );
  const verdicts: Verdict[] = [];
  let stale = false;
  for (const { key, level, step } of places) {
    const recorded = stepsOf(observed, key);
    const result = recorded?.steps.find((one) => one.step === step)?.parts.find((part) => part.level === level);
    verdicts.push(result?.verdict ?? 'NOT_RUN');
    stale ||= recorded !== undefined && recorded.sha !== head;
  }
  const verdict = worstOf(verdicts);
  const status = fromVerdict(verdict);
  return {
    ...optionalCause(causeOf(status, verdict, 'STEP')),
    reason: `journey ${id}: ${verdict}`,
    stale,
    status,
  };
};

const resolveTests = (observed: Observed, ref: Extract<EvidenceRef, { kind: 'tests' }>, head: string): Partial => {
  const outcome = observed.tests.get(keyOf(ref.suite, ref.file)) ?? observed.tests.get(ref.file);
  if (outcome === undefined) {
    return { cause: 'TEST_NOT_RUN', reason: `${ref.file} did not run`, status: 'NOT_RUN' };
  }
  const stale = observed.testsSha !== undefined && observed.testsSha !== head;
  if (outcome.get(FILE_FAILED) === 'FAIL') {
    return { cause: 'TEST_FAILED', reason: `${ref.file} failed to load or run`, stale, status: 'FAIL' };
  }
  const titles = [...outcome.keys()];
  const matched = ref.name === '*' ? titles : titles.filter((title) => title.includes(ref.name));
  if (matched.length === 0) {
    return {
      cause: 'TEST_NOT_RUN',
      reason: `no test of ${ref.file} is titled “${ref.name}”`,
      stale,
      status: 'NOT_RUN',
    };
  }
  if (matched.some((title) => outcome.get(title) !== 'PASS')) {
    return { cause: 'TEST_FAILED', reason: `a test of ${ref.file} failed: “${ref.name}”`, stale, status: 'FAIL' };
  }
  const substitutes = ref.substitutes ?? [];
  if (substitutes.length > 0) {
    return {
      reason: `${matched.length} test(s) of ${ref.file} passed on substitutes (${substitutes.join('; ')}): “${ref.name}”`,
      stale,
      status: 'PASS_WITH_SUBSTITUTES',
    };
  }
  return { reason: `${matched.length} test(s) of ${ref.file} passed: “${ref.name}”`, stale, status: 'PASS' };
};

const resolveDerived = (observed: Observed, plan: PlanType, scenarios: readonly string[], head: string): Partial => {
  const statuses: BulletStatus[] = [];
  const steps: Partial[] = [];
  let stale = false;
  for (const key of scenarios) {
    const recorded = stepsOf(observed, key);
    stale ||= recorded !== undefined && recorded.sha !== head;
    for (const spec of plan.scenarios.find((one) => one.key === key)?.steps ?? []) {
      const step = resolveStep(observed, plan, key, spec.step, head);
      statuses.push(step.status);
      steps.push(step);
    }
  }
  const passed = statuses.filter(isAccepted).length;
  const worst = worstStatus(statuses);
  return {
    ...optionalCause(steps.find((one) => one.status === worst)?.cause),
    reason: `${scenarios.join(', ')}: ${passed} of ${statuses.length} steps PASS`,
    stale,
    status: statuses.length === 0 ? 'NOT_RUN' : worst,
  };
};

const resolveApproval = (approvals: Approvals, approval: string): Partial =>
  approvals.posted.some((one) => one.approval === approval)
    ? { reason: `approval ${approval} is posted`, status: 'PASS' }
    : { cause: 'APPROVAL_NOT_POSTED', reason: `approval ${approval} is not posted on an issue`, status: 'MISSING' };

/**
 * The status of every bullet. Stale evidence (recorded at another commit) is no evidence of the commit asked for: it
 * is NOT_RUN unless `acceptStale` is set, which only the dry run does, and then each result says it is stale.
 */
export const evaluateRegistry = (
  registry: Registry,
  plan: PlanType,
  observed: Observed,
  approvals: Approvals,
  head: string,
  acceptStale: boolean,
): readonly BulletResult[] =>
  registry.bullets.map((bullet): BulletResult => {
    const parts = bullet.evidence.map((ref): Partial => {
      if (ref.kind === 'step') {
        return resolveStep(observed, plan, ref.scenario, ref.step, head);
      }
      if (ref.kind === 'journey') {
        return resolveJourney(observed, plan, ref.id, head);
      }
      if (ref.kind === 'tests') {
        return resolveTests(observed, ref, head);
      }
      if (ref.kind === 'derived') {
        return resolveDerived(observed, plan, ref.scenarios, head);
      }
      return resolveApproval(approvals, ref.approval);
    });
    const stale = parts.some((part) => part.stale === true);
    const reasons = parts.map(({ reason }) => reason);
    let status: BulletStatus = parts.length === 0 ? 'MISSING' : worstStatus(parts.map((part) => part.status));
    let cause: Cause | null = parts.find((part) => part.status === status)?.cause ?? null;
    if (parts.length === 0) {
      reasons.push('no evidence is mapped to this bullet');
      cause = 'NO_EVIDENCE_MAPPED';
    }
    if (stale && !acceptStale && (isAccepted(status) || status === 'FAIL')) {
      status = 'NOT_RUN';
      cause = 'STALE_EVIDENCE';
      reasons.push(`the evidence was recorded at another commit than ${head}`);
    } else if ((status === 'PASS' || status === 'PASS_WITH_SUBSTITUTES') && bullet.gaps.length > 0) {
      status = 'MISSING';
      cause = 'KNOWN_GAP';
      reasons.push(`not covered by the evidence: ${bullet.gaps.map(({ text }) => text).join('; ')}`);
    }
    const declared = bullet.acceptedByRule;
    if (declared !== undefined && status === 'MISSING') {
      status = 'ACCEPTED_BY_RULE';
      cause = null;
      reasons.push(`accepted by owner rule ${declared.rule} without a test: ${declared.reason}`);
    }
    return { bullet, ...optionalCause(cause), reasons, stale, status };
  });

export const countsOf = (statuses: readonly BulletStatus[]) => {
  const count = (wanted: BulletStatus) => statuses.filter((status) => status === wanted).length;
  return {
    ACCEPTED_BY_RULE: count('ACCEPTED_BY_RULE'),
    FAIL: count('FAIL'),
    MISSING: count('MISSING'),
    NOT_RUN: count('NOT_RUN'),
    PASS: count('PASS'),
    PASS_WITH_SUBSTITUTES: count('PASS_WITH_SUBSTITUTES'),
  };
};

export const countsLine = (statuses: readonly BulletStatus[]) => {
  const counts = countsOf(statuses);
  return STATUS_ORDER.map((one) => `${counts[one]} ${one}`).join(', ');
};

/** The status of an issue: the worst of its bullets. */
export const issueStatusOf = (results: readonly BulletResult[], issue: number): BulletStatus =>
  worstStatus(results.filter(({ bullet }) => bullet.issue === issue).map(({ status }) => status));

/** An issue is accepted iff every one of its bullets is PASS, PASS_WITH_SUBSTITUTES or ACCEPTED_BY_RULE. */
export const issueAccepted = (results: readonly BulletResult[], issue: number): boolean =>
  results.some(({ bullet }) => bullet.issue === issue) && isAccepted(issueStatusOf(results, issue));

export const acceptedIssueCount = (registry: Registry, results: readonly BulletResult[]): number =>
  registry.issues.filter(({ issue }) => issueAccepted(results, issue)).length;

/** "45 of 45 accepted: X by passing tests, Y by owner rule without a test": issues of the tree, bullets of the split. */
export const headlineOf = (registry: Registry, results: readonly BulletResult[]): string => {
  const counts = countsOf(results.map(({ status }) => status));
  return `${acceptedIssueCount(registry, results)} of ${registry.issues.length} issues accepted: ${counts.PASS + counts.PASS_WITH_SUBSTITUTES} of ${results.length} bullets by passing tests (${counts.PASS_WITH_SUBSTITUTES} of them with listed substitutes), ${counts.ACCEPTED_BY_RULE} by owner rule without a test`;
};

/**
 * What the tree says of a bullet before anything runs (the dry run): its evidence names tests that exist, with a title
 * the source holds, and each is in a step of the proof, so only a real run is missing (PENDING); or it names a test the
 * tree does not have (MISSING_TEST); or it maps no evidence at all (NO_MAPPING). A bullet with a known gap is never
 * better than PENDING_WITH_GAP: it will not PASS while the gap stands.
 */
export const ReadinessSchema = Schema.Literals(['MISSING_TEST', 'NO_MAPPING', 'PENDING', 'PENDING_WITH_GAP']);
export type Readiness = typeof ReadinessSchema.Type;

const squash = (text: string) => text.replaceAll(/[^\p{L}\p{N}]/gu, '');

export const readinessOf = (
  registry: Registry,
  bullet: Bullet,
  sourceOf: (suite: SuiteKey, file: string) => string | undefined,
): Readiness => {
  if (bullet.evidence.length === 0) {
    return 'NO_MAPPING';
  }
  const stepped = new Set(registry.commands.flatMap(({ tests }) => tests.map(({ file, suite }) => keyOf(suite, file))));
  for (const ref of bullet.evidence) {
    if (ref.kind !== 'tests') {
      continue;
    }
    const source = stepped.has(keyOf(ref.suite, ref.file)) ? sourceOf(ref.suite, ref.file) : undefined;
    const probe = squash((ref.name === '*' ? '' : ref.name).split('${')[0] ?? '');
    if (source === undefined || !squash(source).includes(probe)) {
      return 'MISSING_TEST';
    }
  }
  return bullet.gaps.length > 0 ? 'PENDING_WITH_GAP' : 'PENDING';
};

const READINESS_ORDER: readonly Readiness[] = ['PENDING', 'PENDING_WITH_GAP', 'MISSING_TEST', 'NO_MAPPING'];
const readinessCountsLine = (readiness: ReadonlyMap<string, Readiness>) =>
  READINESS_ORDER.map((one) => {
    const count = [...readiness.values()].filter((value) => value === one).length;
    return `${count} ${one}`;
  }).join(', ');

const cell = (text: string) => text.replaceAll('|', String.raw`\|`).replaceAll('\n', ' ');

export interface TableInput {
  readonly acceptStale: boolean;
  readonly head: string;
  readonly mode: 'dry-run' | 'final' | 'recompute';
  /** A dry run says, for each bullet by id, what the tree says of it before a run. */
  readonly readiness?: ReadonlyMap<string, Readiness>;
  readonly registry: Registry;
  readonly results: readonly BulletResult[];
}

const ownerIssue = (rule: AcceptedByRule | undefined) => (rule?.issue === undefined ? '' : `#${rule.issue}`);

const MODE_NOTES = {
  'dry-run':
    ' (evaluated on the evidence that exists; nothing was built or run; evidence of another commit is shown, marked stale)',
  final: '',
  recompute:
    ' (recomputed from stored results; nothing was built or run; this is no proof of the commit, only the effect of the model)',
} as const;

/**
 * `acceptance-table.md`: the headline, one row per issue (45), the bullets accepted without a test by owner rule, the
 * causes that keep bullets from acceptance, and one row per bullet.
 */
export const tableMarkdown = ({ acceptStale, head, mode, readiness, registry, results }: TableInput): string => {
  const all = results.map(({ status }) => status);
  const ruled = results.filter(({ status }) => status === 'ACCEPTED_BY_RULE');
  const blocked = results.filter(({ status }) => !isAccepted(status));
  const causes = Map.groupBy(blocked, ({ cause, status }) => `${status}: ${cause ?? 'no cause recorded'}`);
  const lines = [
    '# E29 Cart acceptance table (#1906)',
    '',
    `- Commit: \`${head}\``,
    `- Mode: ${mode}${MODE_NOTES[mode]}`,
    `- Headline: ${headlineOf(registry, results)}`,
    '- Rule (product owner, 2026-12-25): a passing test accepts a bullet; where no test is possible or the work is outside #1906, a declared owner rule accepts it without a test. FAIL, NOT_RUN and MISSING are never accepted.',
    `- Bullets: ${results.length}: ${countsLine(all)}`,
    ...(readiness === undefined
      ? []
      : [
          `- Before a run (what the tree says): ${readinessCountsLine(readiness)}`,
          '  (PENDING: its evidence names tests that exist and are in a step of the proof, so only a real run is missing; PENDING_WITH_GAP: the same, with a known gap that keeps it from a PASS; MISSING_TEST: it names a test the tree does not hold; NO_MAPPING: no evidence is mapped)',
        ]),
    ...(acceptStale
      ? [`- Bullets resting on evidence of another commit: ${results.filter(({ stale }) => stale).length}`]
      : []),
    '',
    '## Issues',
    '',
    `| Issue | Title | Accepted | Status | Bullets | ${STATUS_ORDER.join(' | ')} |`,
    `| --- | --- | --- | --- | --- | ${STATUS_ORDER.map(() => '---').join(' | ')} |`,
    ...registry.issues.map(({ issue, title }) => {
      const own = results.filter(({ bullet }) => bullet.issue === issue).map(({ status }) => status);
      const counts = countsOf(own);
      return `| #${issue} | ${cell(title)} | ${issueAccepted(results, issue) ? 'yes' : 'no'} | ${issueStatusOf(results, issue)} | ${own.length} | ${STATUS_ORDER.map((one) => counts[one]).join(' | ')} |`;
    }),
    '',
    '## Accepted without a test (by owner rule)',
    '',
    ...(ruled.length === 0
      ? ['None.']
      : [
          'Nothing below was proven by a test: each bullet is accepted because the owner rule says so, for the reason given.',
          '',
          '| Bullet | Issue | Rule | Reason | Owner | Issue of owner |',
          '| --- | --- | --- | --- | --- | --- |',
          ...ruled.map(
            ({ bullet }) =>
              `| ${bullet.id} | #${bullet.issue} | ${bullet.acceptedByRule?.rule ?? ''} | ${cell(bullet.acceptedByRule?.reason ?? '')} | ${cell(bullet.acceptedByRule?.owner ?? '')} | ${ownerIssue(bullet.acceptedByRule)} |`,
          ),
        ]),
    '',
    '## Not accepted (hard blockers), by cause',
    '',
    ...(blocked.length === 0
      ? ['None.']
      : [
          '| Status: cause | Bullets |',
          '| --- | --- |',
          ...[...causes]
            .toSorted(([left], [right]) => left.localeCompare(right, 'en'))
            .map(([key, own]) => `| ${key} | ${own.length} |`),
        ]),
    '',
    '## Bullets',
    '',
    `| Bullet | Level | Status | ${readiness === undefined ? '' : 'Before a run | '}Stale | Quote or citation | Why |`,
    `| --- | --- | --- | ${readiness === undefined ? '' : '--- | '}--- | --- | --- |`,
    ...results.map(({ bullet, reasons, stale, status }) => {
      const before = readiness === undefined ? '' : `${readiness.get(bullet.id) ?? ''} | `;
      return `| ${bullet.id} | ${bullet.level} | ${status} | ${before}${stale ? 'yes' : ''} | ${cell(bullet.quote)} | ${cell(reasons.join('; '))} |`;
    }),
    '',
  ];
  return lines.join('\n');
};

/** The decoded evidence file of one scenario, as the harness wrote it. */
const EvidenceFileSchema = Schema.Struct({
  scenario: ScenarioKeys,
  sha: Text,
  steps: Schema.Array(
    Schema.Struct({
      command: Text,
      expected: Text,
      observed: Schema.String,
      parts: Schema.Array(
        Schema.Struct({
          blocker: Schema.optionalKey(
            Schema.Struct({ issues: Schema.Array(Schema.Number), owner: Text, reason: Text }),
          ),
          level: Text,
          observed: Schema.String,
          realServices: Schema.Array(Schema.String),
          role: Schema.optionalKey(PartRoleSchema),
          substitutes: Schema.Array(Schema.String),
          verdict: VerdictSchema,
        }),
      ),
      realServices: Schema.Array(Schema.String),
      step: Text,
      substitutes: Schema.Array(Schema.String),
      verdict: VerdictSchema,
    }),
  ),
});

const OPENING = '```json acceptance-evidence\n';

/** The steps an evidence file of the harness records; none when the text holds no readable block. */
export const stepsFromEvidenceMarkdown = (markdown: string) => {
  const start = markdown.indexOf(OPENING);
  const end = start === -1 ? -1 : markdown.indexOf('\n```', start + OPENING.length);
  if (end < 0) {
    return Option.none();
  }
  return Schema.decodeUnknownOption(Schema.fromJsonString(EvidenceFileSchema))(
    markdown.slice(start + OPENING.length, end),
  ).pipe(
    Option.map(({ scenario, sha, steps }) => ({
      scenario,
      sha,
      steps: steps.map((step): StepResult => ({
        ...step,
        parts: step.parts.map((part): PartResult => ({ ...part, role: part.role ?? 'DECISIVE' })),
      })),
    })),
  );
};

const PASSED_IN = /^(?<count>\d+) passed in (?<file>\S+): (?<name>.+)$/u;
const FAILED_IN = /^FAILED in (?<file>\S+): (?<titles>.+)$/u;

/** The test outcomes an evidence file states in the observations of its tests parts, by file. */
export const testsFromSteps = (
  steps: readonly StepResult[],
): ReadonlyMap<string, ReadonlyMap<string, 'FAIL' | 'PASS'>> => {
  const files = new Map<string, Map<string, 'FAIL' | 'PASS'>>();
  const into = (file: string) => {
    const known = files.get(file) ?? new Map<string, 'FAIL' | 'PASS'>();
    files.set(file, known);
    return known;
  };
  for (const step of steps) {
    for (const part of step.parts) {
      for (const segment of part.observed.split(' | ')) {
        const passed = PASSED_IN.exec(segment)?.groups;
        const failed = FAILED_IN.exec(segment)?.groups;
        if (passed !== undefined) {
          into(passed['file'] ?? '').set(passed['name'] ?? '', 'PASS');
        }
        if (failed !== undefined) {
          for (const title of (failed['titles'] ?? '').split('; ')) {
            into(failed['file'] ?? '').set(title, 'FAIL');
          }
        }
      }
    }
  }
  return files;
};
