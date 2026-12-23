import { Effect, flow, Schema } from 'effect';

/**
 * Evidence contract of the D26 Search acceptance (#1676 "Evidence contract", #1704, #1822 J9).
 * One row is one scenario result at one boundary. A row is keyed by
 * `consumer + issue + scenarioId + variant + boundary`; a suite exit code is never a row.
 * What a scenario is and how binding it is comes from the versioned inventory, never from the row.
 */
const passStatus = 'PASS';
const failStatus = 'FAIL';
const blockedStatus = 'BLOCKED';
const notRunStatus = 'NOT RUN';
const notApplicableStatus = 'N/A';
const mandatoryObligation = 'mandatory';
const conditionalObligation = 'conditional';
const strict = { parseOptions: { onExcessProperty: 'error' } } as const;

export const SearchEvidenceStatusSchema = Schema.Literals([
  passStatus,
  failStatus,
  blockedStatus,
  notRunStatus,
  notApplicableStatus,
]);
export type SearchEvidenceStatus = typeof SearchEvidenceStatusSchema.Type;

export const SearchEvidenceObligationSchema = Schema.Literals([mandatoryObligation, conditionalObligation]);

/** The four separately reported proof boundaries. */
export const SearchEvidenceBoundarySchema = Schema.Literals([
  'UNIT_REFERENCE',
  'POSTGRESQL',
  'NATIVE_COMPOSITION',
  'CAPACITY',
]);
export type SearchEvidenceBoundary = typeof SearchEvidenceBoundarySchema.Type;

/** Free text that says something: no blank and no padded values. */
const Text = Schema.String.check(Schema.isPattern(/^\S(?:.*\S)?$/u));
/** A name without a separator, so a joined key has exactly one reading. */
const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z\d][\w.:-]*$/u));
/** A closed reason vocabulary shape, never a sentence. */
const Code = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z\d]*(?:_[A-Z\d]+)*$/u));
const IssueNumber = Schema.Int.check(Schema.isGreaterThan(0));
const AttemptedCaseCount = Schema.Int.check(Schema.isGreaterThan(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const FixtureId = Identifier.pipe(Schema.brand('SearchEvidenceFixtureId'));
const ScenarioId = Identifier.pipe(Schema.brand('SearchEvidenceScenarioId'));
const BuildSha = Schema.String.check(Schema.isPattern(/^(?:[a-f\d]{40}|[a-f\d]{64})$/u));
export const SearchEvidenceRunIdSchema = Identifier.pipe(Schema.brand('SearchEvidenceRunId'));
export const SearchEvidenceOwnerContractVersionsSchema = Schema.Record(Identifier, Identifier).check(
  Schema.isMinProperties(1),
);

export const SearchEvidenceScopedFixtureRefsSchema = Schema.Struct({
  legalEntity: Schema.optionalKey(Identifier),
  locale: Schema.optionalKey(Identifier),
  storefront: Schema.optionalKey(Identifier),
  subjectClass: Schema.optionalKey(Identifier),
  tenant: Identifier,
}).annotate(strict);

const ElapsedNanos = Schema.Int.check(Schema.isGreaterThan(0));
const Recovery = Schema.Struct({
  firstReadNanos: ElapsedNanos,
  recoveryNanos: ElapsedNanos,
  repeatedReadNanos: ElapsedNanos,
})
  .annotate(strict)
  .check(
    Schema.makeFilter(({ firstReadNanos, recoveryNanos }) =>
      recoveryNanos > firstReadNanos ? undefined : 'Recovery must include activation before the first verified read',
    ),
  );

/**
 * The only observations a row may carry (R9, #1822): counts, recovery timings, closed codes and references to
 * synthetic fixture records. There is no field for a query text, a payload or a provider trace.
 * The shape alone does not make a value safe: the roll-up admits a record reference only when the
 * approved fixture manifest lists it and an outcome code only when the inventory entry declares it.
 */
export const SearchEvidenceObservedSafeFieldsSchema = Schema.Struct({
  facetCount: Schema.optionalKey(Count),
  fixtureRecordRefs: Schema.optionalKey(Schema.Array(Identifier)),
  httpStatus: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 100 }))),
  outcomeCode: Schema.optionalKey(Code),
  ownerSet: Schema.optionalKey(Schema.Struct({ blue: Count, red: Count }).annotate(strict)),
  p95Millis: Schema.optionalKey(Count),
  pageCount: Schema.optionalKey(Count),
  recovery: Schema.optionalKey(Recovery),
  sampleCount: Schema.optionalKey(Count),
  total: Schema.optionalKey(Count),
  withdrawal: Schema.optionalKey(
    Schema.Struct({
      answerKind: Schema.Literals(['listing', 'full', 'suggestions']),
      requestRoute: Schema.Literals(['product-searches', 'searches', 'search-suggestions']),
      titleLocale: Schema.Literals(['cs-CZ', 'en-US']),
    }).annotate(strict),
  ),
}).annotate(strict);

/** The row identity. */
const identityFields = {
  boundary: SearchEvidenceBoundarySchema,
  consumer: Identifier,
  issue: IssueNumber,
  scenarioId: ScenarioId,
  variant: Identifier,
} as const;

/** What the row is about; identical for every status, known before anything runs. */
const scenarioFields = {
  ...identityFields,
  expectedRef: Text,
  fixtureId: FixtureId,
  fixtureRevision: Identifier,
  routeOrOperation: Identifier,
  scopedFixtureRefs: SearchEvidenceScopedFixtureRefsSchema,
} as const;

/** Only outcomes and status-specific reasons declared by the inventory may be reported. */
const inventoryFields = {
  ...scenarioFields,
  outcomeCodes: Schema.Array(Code),
  reasonCodes: Schema.Struct({
    [blockedStatus]: Schema.Array(Code),
    [failStatus]: Schema.Array(Code),
    [notApplicableStatus]: Schema.Array(Code),
    [notRunStatus]: Schema.Array(Code),
  }),
} as const;

/** A scenario that always has to be proven. */
const MandatoryInventoryEntrySchema = Schema.Struct({
  ...inventoryFields,
  obligation: Schema.Literal(mandatoryObligation),
}).annotate(strict);

/** A scenario that applies only while its named feature is enabled in the approved scope. */
const ConditionalInventoryEntrySchema = Schema.Struct({
  ...inventoryFields,
  conditionalFeature: Identifier,
  obligation: Schema.Literal(conditionalObligation),
}).annotate(strict);

/** One statically versioned inventory entry: the scenario, its fixture basis, its outcome vocabulary and its obligation. */
export const SearchEvidenceInventoryEntrySchema = Schema.Union([
  MandatoryInventoryEntrySchema,
  ConditionalInventoryEntrySchema,
]);
export type SearchEvidenceInventoryEntry = typeof SearchEvidenceInventoryEntrySchema.Type;

/**
 * The approved synthetic fixture manifest of one fixture revision: the records that exist in it.
 * A row may reference these records and nothing else, so a customer query or its hash is never a reference.
 */
export const SearchEvidenceFixtureManifestSchema = Schema.Struct({
  fixtureId: FixtureId,
  fixtureRevision: Identifier,
  recordRefs: Schema.Array(Identifier),
}).annotate(strict);
export type SearchEvidenceFixtureManifest = typeof SearchEvidenceFixtureManifestSchema.Type;

/** Every row, whatever its status, says which run, build and configuration it was produced for. */
const runFields = {
  buildSha: BuildSha,
  configRevision: Identifier,
  obligation: SearchEvidenceObligationSchema,
  runId: SearchEvidenceRunIdSchema,
} as const;

/** What an executed assertion ran against. */
const executionFields = {
  artifactRef: Text,
  ownerContractVersions: SearchEvidenceOwnerContractVersionsSchema,
  projectionRevision: Identifier,
} as const;

/** A passing assertion must have observed something. A failed attempt can time out before any answer. */
const PassRowSchema = Schema.Struct({
  ...scenarioFields,
  ...runFields,
  ...executionFields,
  caseCount: AttemptedCaseCount,
  observedSafeFields: SearchEvidenceObservedSafeFieldsSchema.check(Schema.isMinProperties(1)),
  status: Schema.Literal(passStatus),
}).annotate(strict);

/** Executed and wrong: unsafe disclosure, error instead of success, wrong sort, declared threshold missed. */
const FailRowSchema = Schema.Struct({
  ...scenarioFields,
  ...runFields,
  ...executionFields,
  caseCount: AttemptedCaseCount,
  observedSafeFields: SearchEvidenceObservedSafeFieldsSchema,
  reasonCode: Code,
  status: Schema.Literal(failStatus),
}).annotate(strict);

/** A mandatory prerequisite is missing; names its owner, issue and the concrete test that unblocks it. */
const BlockedRowSchema = Schema.Struct({
  ...scenarioFields,
  ...runFields,
  dependencyIssue: IssueNumber,
  dependencyOwner: Text,
  reasonCode: Code,
  status: Schema.Literal(blockedStatus),
  unblocksWhen: Text,
}).annotate(strict);

/** Runnable but unexecuted: not selected, dry run, cancelled before evaluation. */
const NotRunRowSchema = Schema.Struct({
  ...scenarioFields,
  ...runFields,
  reasonCode: Code,
  status: Schema.Literal(notRunStatus),
}).annotate(strict);

/** Only a conditional row may be inapplicable, and only with the disabled feature and its evidence named. */
const NotApplicableRowSchema = Schema.Struct({
  ...scenarioFields,
  ...runFields,
  disabledFeature: Identifier,
  justificationRef: Text,
  obligation: Schema.Literal(conditionalObligation),
  reasonCode: Code,
  status: Schema.Literal(notApplicableStatus),
}).annotate(strict);

export const SearchEvidenceRowSchema = Schema.Union([
  PassRowSchema,
  FailRowSchema,
  BlockedRowSchema,
  NotRunRowSchema,
  NotApplicableRowSchema,
]);
export type SearchEvidenceRow = typeof SearchEvidenceRowSchema.Type;

export interface SearchEvidenceRowIdentity {
  readonly boundary: SearchEvidenceBoundary;
  readonly consumer: string;
  readonly issue: number;
  readonly scenarioId: string;
  readonly variant: string;
}

/** Unambiguous because no decoded key part can contain the separator. */
export const searchEvidenceRowKey = (row: SearchEvidenceRowIdentity): string =>
  [row.consumer, `#${row.issue}`, row.scenarioId, row.variant, row.boundary].join('/');

export class SearchEvidenceDecodeError extends Schema.TaggedError<SearchEvidenceDecodeError>()(
  'SearchEvidenceDecodeError',
  {},
) {}

// Schema issues can contain untrusted property names or values. Do not retain them in diagnostics.
const decodeStrict = <S extends Schema.Constraint>(schema: S) =>
  flow(
    Schema.decodeUnknownEffect(schema, strict.parseOptions),
    Effect.mapError(() => new SearchEvidenceDecodeError({})),
  );

/** Strict decode of one row; unknown properties are an error, never silently dropped. */
export const decodeSearchEvidenceRow = decodeStrict(SearchEvidenceRowSchema);

/** Strict decode of one emitted JSON line; one line is one row. */
export const decodeSearchEvidenceLine = decodeStrict(Schema.fromJsonString(SearchEvidenceRowSchema));

/** Strict decode of one inventory entry. */
export const decodeSearchEvidenceInventoryEntry = decodeStrict(SearchEvidenceInventoryEntrySchema);

/** Strict decode of one approved fixture manifest. */
export const decodeSearchEvidenceFixtureManifest = decodeStrict(SearchEvidenceFixtureManifestSchema);
