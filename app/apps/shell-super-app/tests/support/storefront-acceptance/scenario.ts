import { Schema } from 'effect';

/*
 * The vocabulary of the D25 composed acceptance (#1577): what a scenario is, which feature it waits for, and the four
 * results a run may give. The results are values that cannot be built without their evidence: a PASS or FAIL carries
 * the observed artifacts, a NOT_RUN names what is missing and a BLOCKED_UPSTREAM names the operation and its owner.
 */

export const ScenarioStatusSchema = Schema.Literals(['PASS', 'FAIL', 'NOT_RUN', 'BLOCKED_UPSTREAM']);
export type ScenarioStatus = typeof ScenarioStatusSchema.Type;

/** The plan lanes that build D25 features, in the order of the plan pack; e0 is this harness and e1 the acceptance run. */
export const LaneSchema = Schema.Literals([
  'a1',
  'a1b',
  'a2',
  'b1',
  'b2',
  'b3',
  'c1',
  'c2',
  'c3',
  'c4',
  'c5',
  'd1',
  'd2',
  'd3',
  'e0',
  'e1',
]);
export type Lane = typeof LaneSchema.Type;

export const ScenarioFamilySchema = Schema.Literals(['E1', 'QD', 'DS', 'H']);
export type ScenarioFamily = typeof ScenarioFamilySchema.Type;

/** How a scenario is observed: raw HTTP, a real browser, an injected fault, a race, a recovery, or the harness itself. */
export const ScenarioKindSchema = Schema.Literals(['HTTP', 'BROWSER', 'FAULT', 'CONCURRENCY', 'RECOVERY', 'HARNESS']);
export type ScenarioKind = typeof ScenarioKindSchema.Type;

/**
 * One feature of the running D25 world a scenario cannot run without. A capability is present when its owner lane has
 * left its implementation in the tree (see `capabilities.ts`); until then the scenarios that need it are NOT_RUN.
 */
export const CapabilitySchema = Schema.Literals([
  'c1.confidential-path',
  'c1.guard-wired',
  'c1.resolution-wired',
  'a1.host-admission',
  'a1.host-binding-wired',
  'a2.route-targets',
  'b1.address-store',
  'b2.address-changes',
  'b3.http-outcomes',
  'c2.rendered-pages',
  'c5.display-price',
  'd1.public-lookup',
  'd1.registry-reader',
  'd2.change-recovery',
  'd3.search-handoff',
]);
export type Capability = typeof CapabilitySchema.Type;

/** An operation of another owner that D25 cannot do without and that the owner has not published. */
export const UpstreamKeySchema = Schema.Literals([
  'category-public-read',
  'media-bytes',
  'scoped-content-read',
  'b2b-browse',
  'availability-evidence',
  'guest-purchase-proof',
]);
export type UpstreamKey = typeof UpstreamKeySchema.Type;

export const ScenarioIdSchema = Schema.String.check(
  Schema.isPattern(/^(?:(?:E1|H)-\d{2}(?:\.[a-z-]+)?|QD\d|DS-[A-Z0-9-]+)$/u),
).pipe(Schema.brand('ScenarioId'));
export type ScenarioId = typeof ScenarioIdSchema.Type;

/** Which side an exchange of a scenario came from: a storefront deployment, or the Storefront API edge the Shell serves. */
export const ExchangeOriginSchema = Schema.Literals(['DEPLOYMENT', 'EDGE']);
export type ExchangeOrigin = typeof ExchangeOriginSchema.Type;

/**
 * What a row's PASS has to show, declared by the row and checked by the report verifier against the files it cites: an
 * exchange of the stated side, method, path and status, or the trace of a passed Playwright test of the row. A row
 * cannot be passed by an exchange of the wrong side, path or host, of another row, or with a status it did not declare,
 * and one artifact never stands for two expectations.
 */
export const EvidenceExpectationSchema = Schema.Union([
  Schema.Struct({
    /** The request carries a validator (`If-None-Match` or `If-Modified-Since`). */
    conditional: Schema.optionalKey(Schema.Literal(true)),
    kind: Schema.Literal('EXCHANGE'),
    /** For a deployment exchange: the Host is one the deployment does not approve. Otherwise it is an approved one. */
    host: Schema.optionalKey(Schema.Literal('UNAPPROVED')),
    /** The exchange ran under an injected fault and records it. */
    injected: Schema.optionalKey(Schema.Literal(true)),
    label: Schema.String.check(Schema.isNonEmpty()),
    method: Schema.Literals(['GET', 'HEAD']),
    origin: ExchangeOriginSchema,
    /** A regular expression the request path, query included, matches. */
    path: Schema.String.check(Schema.isPattern(/^\^/u)),
    statuses: Schema.NonEmptyArray(Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 100 }))),
  }),
  Schema.Struct({ kind: Schema.Literal('TRACE'), label: Schema.String.check(Schema.isNonEmpty()) }),
]);
export type EvidenceExpectation = typeof EvidenceExpectationSchema.Type;

export const ScenarioDefinitionSchema = Schema.Struct({
  /** What a PASS of this row has to show: every expectation needs a cited artifact that meets it. */
  evidence: Schema.NonEmptyArray(EvidenceExpectationSchema),
  /** The lanes that build what the scenario observes, and so add its runner. */
  owners: Schema.NonEmptyArray(LaneSchema),
  /** What the scenario needs in the running world. */
  family: ScenarioFamilySchema,
  requires: Schema.Array(CapabilitySchema),
  /** The fixture ids of `fixtures.ts` the scenario reads. */
  fixtures: Schema.Array(Schema.String),
  id: ScenarioIdSchema,
  /** The issue numbers whose text the scenario proves. */
  issues: Schema.NonEmptyArray(Schema.Int),
  kind: ScenarioKindSchema,
  /** The public route class under test: host, language and path shape. */
  route: Schema.String,
  title: Schema.String,
  /** Owner operations the scenario cannot pass without, while they are unpublished. */
  upstream: Schema.Array(UpstreamKeySchema),
});
export type ScenarioDefinition = typeof ScenarioDefinitionSchema.Type;

const Sha256Schema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

/** A recorded HTTP exchange, kept as a file whose digest the report states. */
export const HttpExchangeArtifactSchema = Schema.Struct({
  file: Schema.String.check(Schema.isNonEmpty()),
  kind: Schema.Literal('HTTP_EXCHANGE'),
  sha256: Sha256Schema,
});

/** A browser trace archive (Playwright `trace.zip`) of one test, and the verdict the test reported. */
export const BrowserTraceArtifactSchema = Schema.Struct({
  file: Schema.String.check(Schema.isNonEmpty()),
  kind: Schema.Literal('BROWSER_TRACE'),
  /** The Playwright project the test ran in. */
  project: Schema.String.check(Schema.isNonEmpty()),
  sha256: Sha256Schema,
  test: Schema.String.check(Schema.isNonEmpty()),
  testStatus: Schema.Literals(['passed', 'failed']),
});

export const ArtifactSchema = Schema.Union([HttpExchangeArtifactSchema, BrowserTraceArtifactSchema]);
export type Artifact = typeof ArtifactSchema.Type;

/** One thing a runner asserted: what it expected, what it saw, and whether they agree. */
export const CheckSchema = Schema.Struct({
  expected: Schema.String,
  held: Schema.Boolean,
  name: Schema.String.check(Schema.isNonEmpty()),
  observed: Schema.String,
});
export type Check = typeof CheckSchema.Type;

/** A check of what a runner observed. `held` is the runner's comparison; the report lists every check either way. */
export const check = (name: string, held: boolean, expected: string, observed: string): Check => ({
  expected,
  held,
  name,
  observed,
});

const SubstitutionsSchema = Schema.Array(Schema.String.check(Schema.isNonEmpty()));

const PassSchema = Schema.Struct({
  artifacts: Schema.NonEmptyArray(ArtifactSchema),
  /** Every assertion made: a PASS with no check asserted nothing. */
  checks: Schema.NonEmptyArray(
    CheckSchema.check(Schema.makeFilter(({ held }) => held || 'A PASS holds only checks that held')),
  ),
  status: Schema.Literal('PASS'),
  /** The substituted owner seeds this row's world rests on: a PASS that names none rests on none. */
  substitutions: SubstitutionsSchema,
});
const FailSchema = Schema.Struct({
  artifacts: Schema.NonEmptyArray(ArtifactSchema),
  checks: Schema.NonEmptyArray(CheckSchema),
  status: Schema.Literal('FAIL'),
  substitutions: SubstitutionsSchema,
  violations: Schema.NonEmptyArray(Schema.String.check(Schema.isNonEmpty())),
});
const NotRunSchema = Schema.Struct({
  missing: Schema.Array(CapabilitySchema),
  reason: Schema.String.check(Schema.isNonEmpty()),
  status: Schema.Literal('NOT_RUN'),
});
const BlockedSchema = Schema.Struct({
  /** How the absence was established: an OpenAPI check of this run, or a statement of the plan that no probe covers. */
  evidence: Schema.Struct({
    detail: Schema.String.check(Schema.isNonEmpty()),
    kind: Schema.Literals(['OPENAPI_ABSENT', 'DECLARED']),
  }),
  operation: Schema.String.check(Schema.isNonEmpty()),
  ownerIssues: Schema.NonEmptyArray(Schema.Int),
  status: Schema.Literal('BLOCKED_UPSTREAM'),
});

export const ScenarioOutcomeSchema = Schema.Union([PassSchema, FailSchema, NotRunSchema, BlockedSchema]);
export type ScenarioOutcome = typeof ScenarioOutcomeSchema.Type;

const decodeOutcome = Schema.decodeUnknownSync(ScenarioOutcomeSchema);

/** A scenario that was observed and met every check. Without a recorded artifact and a check there is nothing to build. */
export const passed = (
  artifacts: readonly Artifact[],
  checks: readonly Check[],
  substitutions: readonly string[] = [],
): ScenarioOutcome => decodeOutcome({ artifacts, checks, status: 'PASS', substitutions });

/** A scenario whose observation broke a check: the violations (each a check that did not hold) and the artifacts that show them. */
export const failed = (
  artifacts: readonly Artifact[],
  checks: readonly Check[],
  violations: readonly string[],
  substitutions: readonly string[] = [],
): ScenarioOutcome => decodeOutcome({ artifacts, checks, status: 'FAIL', substitutions, violations });

export const notRun = (reason: string, missing: readonly Capability[] = []): ScenarioOutcome =>
  decodeOutcome({ missing, reason, status: 'NOT_RUN' });

export const blockedUpstream = (input: {
  readonly evidence: { readonly detail: string; readonly kind: 'DECLARED' | 'OPENAPI_ABSENT' };
  readonly operation: string;
  readonly ownerIssues: readonly number[];
}): ScenarioOutcome => decodeOutcome({ ...input, status: 'BLOCKED_UPSTREAM' });
