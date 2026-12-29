import { Array as Arr, Option, Schema } from 'effect';

/*
 * The acceptance gate of E29 Cart (#1915: #1997, #1998, #2000, #2002, #2004). It decides, from the OpenAPI document the
 * deployment would serve and the owner surfaces that exist, which of the five acceptance scenarios can run at all. A
 * scenario whose D24 route is not published, or whose owner surface does not exist, is BLOCKED_UPSTREAM naming the
 * operation, the party that owes it and the impact; one that could run without a recorded run is NOT_RUN.
 *
 * A PASS needs recorded runs that decode through RunEvidenceSchema, name real services, state no substitute, carry one
 * identical full sha that is the recorded HEAD, and cover every step of their own scenario. The gate cannot itself prove
 * that the named services were real: `realServices` and `command` are what the recorder attests, and a run with a
 * substitute is refused, not counted. I5 takes its first step from I1-I4, never from a statement.
 */

const ADD_FIRST = 'd24-cart-add-first';
const CHANGE = 'd24-cart-change';
const READ = 'd24-cart-read';
const REMOVE = 'd24-cart-remove';
const RECONFIRM = 'd24-price-confirmation';

const OperationIdSchema = Schema.Literals([ADD_FIRST, CHANGE, READ, REMOVE, RECONFIRM]);
export type OperationId = typeof OperationIdSchema.Type;

/** What an owner has to provide before D24 can relay an operation; it is declared available, never assumed. */
interface OwnerSurface {
  readonly id: string;
  readonly issues: readonly number[];
  readonly owner: string;
}

const CART_OWNER = 'commerce.cart (Cart owner)';
const surface = (id: string, owner: string, issues: readonly number[]): OwnerSurface => ({ id, issues, owner });

export const ownerSurfaces = {
  assortmentAvailability: surface(
    'assortment-and-availability-checks',
    'Assortment and Availability owners',
    [1931, 1972],
  ),
  cartAdd: surface('customer-cart-add', CART_OWNER, [1971, 1972]),
  cartChange: surface('customer-cart-change', CART_OWNER, [1972, 1973]),
  cartRead: surface('customer-cart-read', CART_OWNER, [1971]),
  cartReconfirm: surface('customer-cart-price-confirmation', CART_OWNER, [898, 1972]),
  cartRemove: surface('customer-cart-remove', CART_OWNER, [1972]),
  tax: surface('tax-and-shipping-of-a-cart', 'TAX owner', [2000]),
} as const;

interface PublishedOperation {
  /** The issues of the D24 route; D24 owns the route and nothing behind it. */
  readonly d24Issues: readonly number[];
  readonly id: OperationId;
  readonly impact: string;
  readonly method: 'delete' | 'get' | 'patch' | 'post' | 'put';
  /** The owner surfaces behind the route, each owed by its own owner. */
  readonly ownerSurfaces: readonly OwnerSurface[];
  /** The path of the document, anchored: the mount prefix, then the Cart address. */
  readonly pathPattern: RegExp;
}

const D24_OWNER = 'D24 Storefront API interface owner (ADR-0037: v1 is frozen until the owner publishes it)';
const CART = String.raw`carts/(?:current|\{[^/}]+\})`;
const LINE = String.raw`lines/\{[^/}]+\}`;

export const requiredOperations: readonly PublishedOperation[] = [
  {
    d24Issues: [1974],
    id: READ,
    impact:
      'The reference Storefront cannot open or restore a Cart, so no scenario starts from a Cart; blockers and the continuation to Checkout belong in this read.',
    method: 'get',
    ownerSurfaces: [ownerSurfaces.cartRead],
    pathPattern: new RegExp(`/${CART}$`, 'u'),
  },
  {
    d24Issues: [1931, 1974, 2171],
    id: ADD_FIRST,
    impact:
      'No first add can issue the Guest continuity inside one public request (#1931, #2171, ADR-0041); the retired POST /guest-sessions is not to return.',
    method: 'post',
    ownerSurfaces: [ownerSurfaces.cartAdd, ownerSurfaces.assortmentAvailability],
    pathPattern: new RegExp(`/${CART}/lines$`, 'u'),
  },
  {
    d24Issues: [1973, 1974],
    id: CHANGE,
    impact:
      'Quantity and selection changes, with If-Match and Idempotency-Key, cannot reach the Cart owner (#1972, #1973).',
    method: 'patch',
    ownerSurfaces: [ownerSurfaces.cartChange, ownerSurfaces.tax],
    pathPattern: new RegExp(`/${CART}/${LINE}$`, 'u'),
  },
  {
    d24Issues: [1974],
    id: REMOVE,
    impact: 'A line, and the last line of a Cart, cannot be removed through the edge (#1972).',
    method: 'delete',
    ownerSurfaces: [ownerSurfaces.cartRemove],
    pathPattern: new RegExp(`/${CART}/${LINE}$`, 'u'),
  },
  {
    d24Issues: [1974],
    id: RECONFIRM,
    impact:
      'A customer cannot consciously accept a changed price over all changed lines at once, so no price-change scenario can run (#898, #1975).',
    method: 'post',
    ownerSurfaces: [ownerSurfaces.cartReconfirm],
    pathPattern: new RegExp(`/${CART}/price-confirmation$`, 'u'),
  },
];

const I1 = 'I1-GUEST';
const I2 = 'I2-RETAIL-COUNTERPARTY';
const I3 = 'I3-RECALCULATION';
const I4 = 'I4-CONCURRENCY';
const I5 = 'I5-INDEPENDENCE';

export const ScenarioKeySchema = Schema.Literals([I1, I2, I3, I4, I5]);
export type ScenarioKey = typeof ScenarioKeySchema.Type;

interface Scenario {
  readonly derivesFirstStepFrom?: readonly ScenarioKey[];
  readonly issue: number;
  readonly key: ScenarioKey;
  readonly requires: readonly OperationId[];
  /** What the run has to show, as the issue words it; every step needs recorded evidence. */
  readonly steps: readonly string[];
  readonly title: string;
}

const WHOLE_PATH: readonly OperationId[] = [READ, ADD_FIRST, CHANGE, REMOVE];

export const scenarios: readonly Scenario[] = [
  {
    issue: 1997,
    key: I1,
    requires: WHOLE_PATH,
    steps: [
      'public detail and empty read create no Cart',
      'first add in one request issues Guest continuity and creates one OPEN Cart',
      'rejected first add without price, Assortment PURCHASE or Availability creates no Cart, also directly through the API',
      'change, reload, remove last line and return to the same OPEN Cart',
      'a second session with the Cart reference reads and changes nothing',
      'lost, revoked and expired session, and the 30 day boundary of #1978',
      'ambiguous Market Resolution asks for a choice (SELECTION_REQUIRED)',
    ],
    title: 'Guest purchase preparation',
  },
  {
    issue: 1998,
    key: I2,
    requires: WHOLE_PATH,
    steps: [
      'Retail Customer create, read, change, remove, return, expire',
      'Counterparty Buyer create, read, change, remove, return, expire, and a Buyer of the same company cannot read another Cart',
      'revocation and change of rights stop access at once',
      'Guest to Retail transition asks for a choice and merges nothing (#1934)',
      'the own Cart is restored on another device',
      'Repeat Order through the Customer Context Action, input and resulting Cart',
    ],
    title: 'Retail and Counterparty purchase preparation',
  },
  {
    issue: 2000,
    key: I3,
    requires: [READ, CHANGE, RECONFIRM],
    steps: [
      'displayed and owner results agree, including the total of the whole purchase',
      'Quantity Normalization shown and enforced on the server',
      'Voucher change, tax and shipping that is not shown as free',
      'price change in both directions needs a conscious confirmation; confirming does not cure a shortage',
      'a change of purchase intent or commercial context revalidates the whole affected purchase',
    ],
    title: 'Commercial recalculation and revalidation',
  },
  {
    issue: 2002,
    key: I4,
    requires: [ADD_FIRST, CHANGE, REMOVE, READ],
    steps: [
      'parallel changes: at most one effect each, foreign and newer data kept',
      'lost response and retry with the same Idempotency-Key apply once',
      'one owner out: an unrelated operation still works and the outage is not an empty Cart',
      'a stale revision answers a conflict with no new revision',
      'no leak of another visit in any of the above',
    ],
    title: 'Concurrent mutations and owner outage',
  },
  {
    derivesFirstStepFrom: [I1, I2, I3, I4],
    issue: 2004,
    key: I5,
    requires: [...WHOLE_PATH, RECONFIRM],
    steps: [
      'I1, I2, I3 and I4 all PASS on one SHA',
      'reference UI uses @techsio/ui-kit and its tokens',
      'dependencies stay selective: no module imports another deployment private source',
      'published contracts stay compatible with the baseline',
    ],
    title: 'Module independence and contract compatibility',
  },
];

/** One real run of one step: where it ran, which services were real, and what was seen. Never a recorded secret. */
export const RunEvidenceSchema = Schema.Struct({
  command: Schema.String.check(Schema.isNonEmpty()),
  holds: Schema.Boolean,
  observed: Schema.String.check(Schema.isNonEmpty()),
  realServices: Schema.NonEmptyArray(Schema.String.check(Schema.isNonEmpty())),
  scenario: ScenarioKeySchema,
  sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
  step: Schema.String.check(Schema.isNonEmpty()),
  substitutes: Schema.Array(Schema.String),
});
export type RunEvidence = typeof RunEvidenceSchema.Type;

/** What a recorder hands over: the HEAD it ran at and every run it recorded, still unchecked. */
export interface RunRecord {
  readonly head: string;
  readonly runs: unknown;
}

export interface MissingOperation {
  readonly impact: string;
  readonly operation: OperationId;
  /** Who owes it: the D24 route and each missing owner surface, separately. */
  readonly owed: readonly { readonly issues: readonly number[]; readonly owner: string; readonly what: string }[];
}

/** A step the recorder could not run because an owner owes something: what, who owes it and why, as recorded. */
export interface RecordedBlocker {
  readonly issues: readonly number[];
  readonly owner: string;
  readonly reason: string;
  readonly step: string;
}

export type Result =
  | {
      readonly kind: 'BLOCKED_UPSTREAM';
      readonly missing: readonly MissingOperation[];
      readonly recorded?: readonly RecordedBlocker[];
    }
  | { readonly kind: 'FAIL'; readonly violations: readonly string[] }
  | { readonly kind: 'NOT_RUN'; readonly reason: string }
  | { readonly kind: 'PASS'; readonly steps: number };

const OpenApiDocumentSchema = Schema.Struct({
  paths: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
});
export type OpenApiDocument = typeof OpenApiDocumentSchema.Type;
/** The paths of a served OpenAPI document, parsed where it enters the gate. */
export const readDocument = Schema.decodeUnknownSync(OpenApiDocumentSchema);

const isPublished = (document: OpenApiDocument, operation: PublishedOperation): boolean =>
  Object.entries(document.paths).some(
    ([path, methods]) => operation.pathPattern.test(path) && Object.hasOwn(methods, operation.method),
  );

/**
 * The operations a scenario needs that are not there, each with what is owed and by whom: the D24 route when the
 * document does not publish it, and each owner surface that was not declared available. A published D24 route does not
 * hide a missing owner, and a missing owner is not D24's.
 */
export const missingOperations = (
  document: OpenApiDocument,
  scenario: Scenario,
  available: ReadonlySet<string> = new Set(),
): readonly MissingOperation[] =>
  requiredOperations
    .filter(({ id }) => scenario.requires.includes(id))
    .flatMap((operation): readonly MissingOperation[] => {
      const owed = [
        ...(isPublished(document, operation)
          ? []
          : [{ issues: operation.d24Issues, owner: D24_OWNER, what: `${operation.method.toUpperCase()} route` }]),
        ...operation.ownerSurfaces
          .filter(({ id }) => !available.has(id))
          .map(({ id, issues, owner }) => ({ issues, owner, what: id })),
      ];
      return owed.length === 0 ? [] : [{ impact: operation.impact, operation: operation.id, owed }];
    });

const decodeRuns = Schema.decodeUnknownOption(Schema.Array(RunEvidenceSchema));
const FULL_SHA = /^[0-9a-f]{40}$/u;

/** The recorded runs, or why they cannot be counted at all. */
const countableRuns = (
  record: RunRecord,
  currentHead: string | undefined,
): { readonly runs: readonly RunEvidence[] } | { readonly refusal: string } => {
  if (!FULL_SHA.test(record.head)) {
    return { refusal: 'the recorded HEAD is not a full sha' };
  }
  if (currentHead !== undefined && currentHead !== record.head) {
    return { refusal: `the runs were recorded at ${record.head}, not at ${currentHead}` };
  }
  const decoded = decodeRuns(record.runs);
  if (Option.isNone(decoded)) {
    return { refusal: 'the recorded runs do not decode as run evidence' };
  }
  const substituted = decoded.value.filter(({ substitutes }) => substitutes.length > 0);
  if (substituted.length > 0) {
    return {
      refusal: `a substitute was used (${substituted.map(({ step }) => step).join('; ')}); only real services count`,
    };
  }
  const strayed = decoded.value.filter(({ sha }) => sha !== record.head);
  if (strayed.length > 0) {
    return { refusal: `runs at another sha than the recorded HEAD: ${strayed.map(({ step }) => step).join('; ')}` };
  }
  return { runs: decoded.value };
};

const judge = (scenario: Scenario, runs: readonly RunEvidence[], derivedHolds: boolean): Result => {
  const own = runs.filter(({ scenario: key }) => key === scenario.key);
  const stepsToRun = scenario.derivesFirstStepFrom === undefined ? scenario.steps : scenario.steps.slice(1);
  const known = own.filter(({ step }) => stepsToRun.includes(step));
  const failed = known.filter(({ holds }) => !holds);
  if (failed.length > 0) {
    return { kind: 'FAIL', violations: failed.map(({ observed, step }) => `${step}: ${observed}`) };
  }
  if (!derivedHolds) {
    return {
      kind: 'NOT_RUN',
      reason: `${scenario.steps[0] ?? 'the first step'}: I1, I2, I3 and I4 have to PASS first`,
    };
  }
  const unrun = stepsToRun.filter((step) => !known.some((run) => run.step === step));
  return unrun.length > 0
    ? { kind: 'NOT_RUN', reason: `no recorded real run of: ${unrun.join('; ')}` }
    : { kind: 'PASS', steps: scenario.steps.length };
};

export interface ScenarioResult {
  readonly key: ScenarioKey;
  readonly result: Result;
}

/**
 * The result of every scenario. A missing operation (a D24 route or an owner surface) blocks a scenario whatever was
 * recorded; runs that cannot be counted (they do not decode, name a substitute, or differ in sha from the recorded HEAD
 * or from `currentHead`) leave a scenario NOT_RUN with the refusal named; a step that did not hold fails it; and only
 * runs that cover every step of their own scenario with a held result are a PASS. I5 passes only when I1-I4 passed.
 */
export const resultsOf = (
  document: OpenApiDocument,
  record?: RunRecord,
  available: ReadonlySet<string> = new Set(),
  currentHead?: string,
): readonly ScenarioResult[] => {
  const counted = record === undefined ? { refusal: 'no run was recorded' } : countableRuns(record, currentHead);
  const results = new Map<ScenarioKey, Result>();
  for (const scenario of scenarios) {
    const missing = missingOperations(document, scenario, available);
    const derivedHolds =
      scenario.derivesFirstStepFrom === undefined ||
      scenario.derivesFirstStepFrom.every((key) => results.get(key)?.kind === 'PASS');
    if (missing.length > 0) {
      results.set(scenario.key, { kind: 'BLOCKED_UPSTREAM', missing });
    } else if ('refusal' in counted) {
      results.set(scenario.key, { kind: 'NOT_RUN', reason: counted.refusal });
    } else {
      results.set(scenario.key, judge(scenario, counted.runs, derivedHolds));
    }
  }
  return scenarios.map(({ key }) => ({ key, result: results.get(key) ?? { kind: 'NOT_RUN', reason: 'not judged' } }));
};

/** The result of one scenario, judged as `resultsOf` judges it. */
export const resultOf = (
  document: OpenApiDocument,
  scenario: Scenario,
  record?: RunRecord,
  available: ReadonlySet<string> = new Set(),
  currentHead?: string,
): Result =>
  resultsOf(document, record, available, currentHead).find(({ key }) => key === scenario.key)?.result ?? {
    kind: 'NOT_RUN',
    reason: 'not judged',
  };

/** E29 is accepted as a whole only when each of the five distinct scenarios passed; any other result is named, never rounded up. */
export const verdictOf = (results: readonly ScenarioResult[]): 'ACCEPTED_LOCALLY' | 'NOT_ACCEPTED' =>
  results.length === scenarios.length &&
  scenarios.every(({ key }) => results.filter((one) => one.key === key).length === 1) &&
  results.every(({ result }) => result.kind === 'PASS')
    ? 'ACCEPTED_LOCALLY'
    : 'NOT_ACCEPTED';

/*
 * The evidence of the composed acceptance harness (`apps/shell-super-app/tests/support/storefront-acceptance/cart`), one
 * file per scenario below `app/docs/evidence/1906/`. The harness gives every step one of five verdicts; this gate decides
 * what each may count for. Only PASS counts, and only when it names real services, states no substitute and every part of
 * it passed. A step run on a substitute (SUBSTITUTED) is never a PASS: the scenario is not accepted, and the substitute is
 * named. A recorded blocker keeps the scenario BLOCKED_UPSTREAM with the owner that owes it.
 */
const VerdictSchema = Schema.Literals(['PASS', 'FAIL', 'BLOCKED_UPSTREAM', 'SUBSTITUTED', 'NOT_RUN']);
export type Verdict = typeof VerdictSchema.Type;

const NonEmptyText = Schema.String.check(Schema.isNonEmpty());

const EvidencePartSchema = Schema.Struct({
  blocker: Schema.optionalKey(
    Schema.Struct({
      issues: Schema.Array(Schema.Number),
      owner: NonEmptyText,
      reason: NonEmptyText,
    }),
  ),
  level: NonEmptyText,
  observed: NonEmptyText,
  realServices: Schema.Array(Schema.String),
  /** SUPPORTING: a lower level with a scripted neighbour (H9a); evidence written before the level model is DECISIVE. */
  role: Schema.optionalKey(Schema.Literals(['DECISIVE', 'SUPPORTING'])),
  substitutes: Schema.Array(Schema.String),
  verdict: VerdictSchema,
});

const EvidenceStepSchema = Schema.Struct({
  command: NonEmptyText,
  expected: NonEmptyText,
  observed: NonEmptyText,
  parts: Schema.NonEmptyArray(EvidencePartSchema),
  realServices: Schema.Array(Schema.String),
  step: NonEmptyText,
  substitutes: Schema.Array(Schema.String),
  verdict: VerdictSchema,
});

/** One scenario file of the harness: the commit it ran on, the command, and a verdict per step. */
export const AcceptanceEvidenceSchema = Schema.Struct({
  command: NonEmptyText,
  scenario: ScenarioKeySchema,
  sha: Schema.String.check(Schema.isPattern(FULL_SHA)),
  steps: Schema.NonEmptyArray(EvidenceStepSchema),
});
export type AcceptanceEvidence = typeof AcceptanceEvidenceSchema.Type;

const decodeEvidence = Schema.decodeUnknownOption(AcceptanceEvidenceSchema);

/** The JSON text of an evidence file in Markdown: the one fenced block that opens with the marker line. */
export const evidenceJsonOf = (markdown: string): string | undefined => {
  const opening = '```json acceptance-evidence\n';
  const start = markdown.indexOf(opening);
  const end = start === -1 ? -1 : markdown.indexOf('\n```', start + opening.length);
  return end < 0 ? undefined : markdown.slice(start + opening.length, end);
};

/** What a verdict may stand for: a step passes only on real services alone, with every part passed. */
const stepViolations = (evidence: AcceptanceEvidence, scenario: Scenario): readonly string[] => {
  const known = new Set(scenario.steps);
  const seen = new Set<string>();
  return evidence.steps.flatMap((step) => {
    const found: string[] = [];
    if (!known.has(step.step)) {
      found.push(`${step.step}: not a step of ${scenario.key}`);
    }
    if (seen.has(step.step)) {
      found.push(`${step.step}: recorded twice`);
    }
    seen.add(step.step);
    if (step.verdict === 'PASS') {
      // The verdict of a step is that of its decisive parts; a supporting part is a lower level and may script a
      // neighbour, but it never passes a step that it fails.
      const decisive = step.parts.filter(({ role }) => role !== 'SUPPORTING');
      if (step.substitutes.length > 0 || decisive.some(({ substitutes }) => substitutes.length > 0)) {
        found.push(`${step.step}: PASS names a substitute (${[...step.substitutes].join('; ')})`);
      }
      if (
        step.realServices.length === 0 ||
        decisive.length === 0 ||
        decisive.some(({ verdict }) => verdict !== 'PASS') ||
        step.parts.some(({ role, verdict }) => role === 'SUPPORTING' && verdict === 'FAIL')
      ) {
        found.push(`${step.step}: PASS without real services or with a part that did not pass`);
      }
    }
    return found;
  });
};

const worst = (verdicts: readonly Verdict[]): Verdict =>
  (['FAIL', 'BLOCKED_UPSTREAM', 'NOT_RUN', 'SUBSTITUTED', 'PASS'] as const).find((one) => verdicts.includes(one)) ??
  'NOT_RUN';

const refuseSubstitutedPass = (evidence: AcceptanceEvidence): readonly string[] =>
  evidence.steps.flatMap((step) =>
    step.verdict === 'PASS' && step.substitutes.length > 0 ? [`${step.step}: ${step.substitutes.join('; ')}`] : [],
  );

/**
 * The results of the five scenarios from the evidence files the harness wrote. Evidence that does not decode, was not
 * recorded at `currentHead`, or states a PASS it cannot stand behind is refused; the results otherwise follow the
 * strictest verdict of a scenario: FAIL, then BLOCKED_UPSTREAM naming the owner, then NOT_RUN for a step that ran on a
 * substitute or did not run. Only a scenario whose every step is a clean PASS is judged by `resultsOf`, and so can be
 * a PASS.
 */
export const resultsFromEvidence = (
  document: OpenApiDocument,
  files: readonly unknown[],
  available: ReadonlySet<string> = new Set(),
  currentHead?: string,
): readonly ScenarioResult[] => {
  const decoded = files.map((file) => decodeEvidence(file));
  const evidence = decoded.flatMap((one) => (Option.isSome(one) ? [one.value] : []));
  const undecodable = decoded.length - evidence.length;
  const heads = [...new Set(evidence.map(({ sha }) => sha))];
  const head = heads[0] ?? '';
  const passing = evidence.flatMap((one) =>
    one.steps.flatMap((step): readonly RunEvidence[] =>
      step.verdict === 'PASS' && step.substitutes.length === 0 && Arr.isReadonlyArrayNonEmpty(step.realServices)
        ? [
            {
              command: step.command,
              holds: true,
              observed: step.observed,
              realServices: step.realServices,
              scenario: one.scenario,
              sha: one.sha,
              step: step.step,
              substitutes: [],
            },
          ]
        : [],
    ),
  );
  const base = resultsOf(document, { head, runs: passing }, available, currentHead);
  return base.map(({ key, result }): ScenarioResult => {
    const scenario = scenarios.find((one) => one.key === key);
    const own = evidence.filter(({ scenario: owned }) => owned === key);
    if (scenario === undefined || (result.kind === 'BLOCKED_UPSTREAM' && result.missing.length > 0)) {
      return { key, result };
    }
    if (undecodable > 0 || heads.length > 1) {
      return { key, result: { kind: 'NOT_RUN', reason: 'the evidence does not decode or names more than one sha' } };
    }
    if (currentHead !== undefined && own.some(({ sha }) => sha !== currentHead)) {
      return { key, result: { kind: 'NOT_RUN', reason: `the evidence was not recorded at ${currentHead}` } };
    }
    const violations = own.flatMap((one) => stepViolations(one, scenario));
    if (violations.length > 0) {
      return { key, result: { kind: 'FAIL', violations } };
    }
    const steps = own.flatMap(({ steps: recorded }) => recorded);
    const failed = steps.filter(({ verdict }) => verdict === 'FAIL');
    if (failed.length > 0) {
      return { key, result: { kind: 'FAIL', violations: failed.map(({ observed, step }) => `${step}: ${observed}`) } };
    }
    const blocked = steps.flatMap((step) =>
      step.parts.flatMap(({ blocker, role, verdict }) =>
        verdict === 'BLOCKED_UPSTREAM' && blocker !== undefined && role !== 'SUPPORTING'
          ? [{ ...blocker, step: step.step }]
          : [],
      ),
    );
    if (blocked.length > 0) {
      return { key, result: { kind: 'BLOCKED_UPSTREAM', missing: [], recorded: blocked } };
    }
    const substituted = own.flatMap(refuseSubstitutedPass);
    const notReal = steps.filter(({ verdict }) => verdict === 'SUBSTITUTED' || verdict === 'NOT_RUN');
    if (substituted.length > 0 || notReal.length > 0) {
      const named = notReal.map(({ step, substitutes, verdict }) => `${step} (${verdict}: ${substitutes.join('; ')})`);
      return {
        key,
        result: { kind: 'NOT_RUN', reason: `a real run is missing: ${[...substituted, ...named].join('; ')}` },
      };
    }
    return {
      key,
      result:
        worst(steps.map(({ verdict }) => verdict)) === 'PASS' ? result : { kind: 'NOT_RUN', reason: 'no verdict' },
    };
  });
};
