import { matchesWithdrawal } from './withdrawal.mts';
import { Effect, Schema } from 'effect';

import {
  SearchEvidenceObservedSafeFieldsSchema,
  SearchEvidenceOwnerContractVersionsSchema,
  searchEvidenceRowKey,
} from './schema.mts';
import type {
  SearchEvidenceFixtureManifest,
  SearchEvidenceInventoryEntry,
  SearchEvidenceRow,
  SearchEvidenceStatus,
} from './schema.mts';

export const SearchEvidenceRejectionReasonSchema = Schema.Literals([
  'EMPTY_SELECTION',
  'DUPLICATE_ROW',
  'UNEXPECTED_ROW',
  'OBLIGATION_MISMATCH',
  'FIXTURE_MISMATCH',
  'STALE_ARTIFACT',
  'INAPPLICABLE_CLAIM_REFUSED',
  'UNSAFE_OBSERVATION',
  'UNDECLARED_REASON',
]);
export type SearchEvidenceRejectionReason = typeof SearchEvidenceRejectionReasonSchema.Type;

/** The evidence set is not admissible; nothing is rolled up from it. */
export class SearchEvidenceRejected extends Schema.TaggedError<SearchEvidenceRejected>()('SearchEvidenceRejected', {
  keys: Schema.Array(Schema.String),
  reason: SearchEvidenceRejectionReasonSchema,
}) {}

/** What the selected proof is about: the build, run, configuration and projection generation under proof. */
export interface SearchEvidenceBasis {
  readonly buildSha: string;
  readonly configRevision: string;
  readonly projectionRevision: string;
  readonly runId: string;
}

/**
 * The trusted manifest pins artifacts, owner contracts and disabled features per scenario. An
 * unexecuted scenario doesn't need owner versions; a reported execution may never supply its own pins.
 */
export interface SearchEvidenceSelectedScenario {
  readonly artifactRefs: readonly string[];
  readonly disabledFeatures: readonly { readonly feature: string; readonly justificationRef: string }[];
  readonly entry: SearchEvidenceInventoryEntry;
  readonly ownerContractVersions?: typeof SearchEvidenceOwnerContractVersionsSchema.Type;
}

/**
 * One roll-up scope: the scenarios selected for it (every scenario, not only the implemented ones),
 * the approved manifests of their fixtures, the rows reported for them, and the basis every row must
 * have been produced for.
 */
export interface SearchEvidenceSelection {
  readonly basis: SearchEvidenceBasis;
  readonly fixtures: readonly SearchEvidenceFixtureManifest[];
  readonly rows: readonly SearchEvidenceRow[];
  readonly scenarios: readonly SearchEvidenceSelectedScenario[];
}

export interface SearchEvidenceRollUp {
  readonly blocked: number;
  readonly failed: number;
  readonly missingKeys: readonly string[];
  readonly notApplicable: number;
  readonly notRun: number;
  readonly passed: number;
  readonly status: SearchEvidenceStatus;
}

interface ReportedRow {
  readonly key: string;
  readonly row: SearchEvidenceRow;
  readonly scenario: SearchEvidenceSelectedScenario;
}

type AdmittedRow = Pick<SearchEvidenceRow, 'obligation' | 'status'> & { readonly key: string };

/** The verdict uses only primitive values copied at admission. */
interface AdmittedEvidence {
  readonly rows: readonly AdmittedRow[];
  readonly selectedKeys: readonly string[];
}

const passStatus = 'PASS';
const failStatus = 'FAIL';
const blockedStatus = 'BLOCKED';
const notRunStatus = 'NOT RUN';
const notApplicableStatus = 'N/A';
const mandatoryObligation = 'mandatory';

const duplicatesOf = (keys: readonly string[]): readonly string[] => [
  ...new Set(keys.filter((key, index) => keys.indexOf(key) !== index)),
];

/** Unambiguous because neither part can contain the separator. */
const fixtureKey = (fixture: { readonly fixtureId: string; readonly fixtureRevision: string }): string =>
  `${fixture.fixtureId}@${fixture.fixtureRevision}`;

const sameContracts = Schema.toEquivalence(SearchEvidenceOwnerContractVersionsSchema);

/** The row describes the scenario exactly as the inventory does: same fixture, scope, route and expectation. */
const sameFixture = (
  { row, scenario: { entry } }: ReportedRow,
  approved: ReadonlyMap<string, ReadonlySet<string>>,
): boolean =>
  ((row.status !== passStatus && row.status !== failStatus) || approved.has(fixtureKey(row))) &&
  row.expectedRef === entry.expectedRef &&
  row.fixtureId === entry.fixtureId &&
  row.fixtureRevision === entry.fixtureRevision &&
  row.routeOrOperation === entry.routeOrOperation &&
  row.scopedFixtureRefs.legalEntity === entry.scopedFixtureRefs.legalEntity &&
  row.scopedFixtureRefs.locale === entry.scopedFixtureRefs.locale &&
  row.scopedFixtureRefs.storefront === entry.scopedFixtureRefs.storefront &&
  row.scopedFixtureRefs.subjectClass === entry.scopedFixtureRefs.subjectClass &&
  row.scopedFixtureRefs.tenant === entry.scopedFixtureRefs.tenant;

/**
 * Every row belongs to this run, build and configuration; an executed row also to this generation and
 * to an artifact the run produced for its own scenario, never to a sibling's.
 */
const sameBasis = ({ row, scenario }: ReportedRow, basis: SearchEvidenceBasis): boolean =>
  row.buildSha === basis.buildSha &&
  row.runId === basis.runId &&
  row.configRevision === basis.configRevision &&
  ((row.status !== passStatus && row.status !== failStatus) ||
    (row.projectionRevision === basis.projectionRevision &&
      scenario.artifactRefs.includes(row.artifactRef) &&
      scenario.ownerContractVersions !== undefined &&
      sameContracts(scenario.ownerContractVersions, row.ownerContractVersions)));

/** N/A stands only for the feature the inventory names, and only while it is disabled in this scenario's own scope. */
const applicabilityHolds = ({ row, scenario }: ReportedRow): boolean =>
  row.status !== notApplicableStatus ||
  (scenario.entry.obligation !== mandatoryObligation &&
    row.disabledFeature === scenario.entry.conditionalFeature &&
    scenario.disabledFeatures.some(
      ({ feature, justificationRef }) => feature === row.disabledFeature && justificationRef === row.justificationRef,
    ));

const reasonIsDeclared = ({ row, scenario: { entry } }: ReportedRow): boolean =>
  row.status === passStatus || entry.reasonCodes[row.status].includes(row.reasonCode);

const sameObservations = Schema.toEquivalence(SearchEvidenceObservedSafeFieldsSchema);

// This is the independent judgment for the fixed Core SQL fixture, not a result inferred from the reported page.
const assignedOwnerSet = {
  facetCount: 2,
  fixtureRecordRefs: ['item-x', 'item-b', 'item-c', 'item-d', 'item-z'],
  ownerSet: { blue: 4, red: 3 },
  pageCount: 3,
  total: 5,
} as const;

const matchesSqlProof = (
  entry: SearchEvidenceInventoryEntry,
  row: Extract<SearchEvidenceRow, { status: 'PASS' | 'FAIL' }>,
): boolean => {
  const fields = row.observedSafeFields;
  const coreSql = entry.issue === 1822 && entry.consumer === 'core' && entry.boundary === 'POSTGRESQL';
  if (coreSql && entry.scenarioId === 'J9-OWNER-SET') {
    return row.status === passStatus ? sameObservations(fields, assignedOwnerSet) : fields.recovery === undefined;
  }
  if (fields.ownerSet !== undefined) {
    return false;
  }
  if (coreSql && entry.scenarioId === 'J9-RECOVERY') {
    return row.status === failStatus || fields.recovery !== undefined;
  }
  return fields.recovery === undefined;
};

/** An executed row reports only records of its approved fixture and outcomes its inventory entry declares. */
const observationsAreSafe = (
  { row, scenario: { entry } }: ReportedRow,
  recordRefs: ReadonlyMap<string, ReadonlySet<string>>,
): boolean => {
  if (row.status !== passStatus && row.status !== failStatus) {
    return true;
  }
  const { fixtureRecordRefs = [], outcomeCode } = row.observedSafeFields;
  if (
    entry.fixtureId === 'company-baskets' &&
    row.status === passStatus &&
    (row.caseCount !== 1 || !matchesWithdrawal(entry.variant, row.observedSafeFields))
  ) {
    return false;
  }
  if (!matchesSqlProof(entry, row)) {
    return false;
  }
  const approved = recordRefs.get(fixtureKey(entry));
  return (
    fixtureRecordRefs.every((recordRef) => approved?.has(recordRef) === true) &&
    (outcomeCode === undefined
      ? row.status === failStatus || entry.outcomeCodes.length === 0
      : entry.outcomeCodes.includes(outcomeCode))
  );
};

const refusedBy = (
  reported: readonly ReportedRow[],
  reason: SearchEvidenceRejectionReason,
  holds: (reportedRow: ReportedRow) => boolean,
): SearchEvidenceRejected | undefined => {
  const keys = reported.flatMap((reportedRow) => (holds(reportedRow) ? [] : [reportedRow.key]));
  return keys.length > 0 ? new SearchEvidenceRejected({ keys, reason }) : undefined;
};

const fail = (rejection: SearchEvidenceRejected): Effect.Effect<never, SearchEvidenceRejected> =>
  Effect.fail(rejection);

const admit = (selection: SearchEvidenceSelection): Effect.Effect<AdmittedEvidence, SearchEvidenceRejected> => {
  const scenarios = [...selection.scenarios];
  const rows = [...selection.rows];
  if (scenarios.length === 0) {
    return fail(new SearchEvidenceRejected({ keys: [], reason: 'EMPTY_SELECTION' }));
  }
  const selectedKeys = scenarios.map((scenario) => searchEvidenceRowKey(scenario.entry));
  const rowKeys = rows.map(searchEvidenceRowKey);
  const selected = new Map(scenarios.map((scenario, index) => [selectedKeys[index], scenario]));
  const duplicates = [...duplicatesOf(selectedKeys), ...duplicatesOf(rowKeys)];
  if (duplicates.length > 0) {
    return fail(
      new SearchEvidenceRejected({ keys: duplicates.filter((key) => selected.has(key)), reason: 'DUPLICATE_ROW' }),
    );
  }
  if (rowKeys.some((key) => !selected.has(key))) {
    return fail(new SearchEvidenceRejected({ keys: [], reason: 'UNEXPECTED_ROW' }));
  }
  const reported = rows.flatMap((row): readonly ReportedRow[] => {
    const key = searchEvidenceRowKey(row);
    const scenario = selected.get(key);
    return scenario === undefined ? [] : [{ key, row, scenario }];
  });
  const recordRefs = new Map(
    selection.fixtures.map((fixture) => [fixtureKey(fixture), new Set(fixture.recordRefs)] as const),
  );
  if (recordRefs.size !== selection.fixtures.length) {
    return fail(new SearchEvidenceRejected({ keys: [], reason: 'FIXTURE_MISMATCH' }));
  }
  const rejection =
    refusedBy(reported, 'OBLIGATION_MISMATCH', ({ row, scenario }) => row.obligation === scenario.entry.obligation) ??
    refusedBy(reported, 'FIXTURE_MISMATCH', (reportedRow) => sameFixture(reportedRow, recordRefs)) ??
    refusedBy(reported, 'STALE_ARTIFACT', (reportedRow) => sameBasis(reportedRow, selection.basis)) ??
    refusedBy(reported, 'INAPPLICABLE_CLAIM_REFUSED', applicabilityHolds) ??
    refusedBy(reported, 'UNDECLARED_REASON', reasonIsDeclared) ??
    refusedBy(reported, 'UNSAFE_OBSERVATION', (reportedRow) => observationsAreSafe(reportedRow, recordRefs));
  if (rejection !== undefined) {
    return fail(rejection);
  }
  return Effect.succeed({
    rows: reported.map(({ key, row, scenario }) => ({
      key,
      obligation: scenario.entry.obligation,
      status: row.status,
    })),
    selectedKeys,
  });
};

/** Obligations are the inventory's; admission has already refused every row that states another one. */
const statusOf = (rows: readonly AdmittedRow[], missingKeys: readonly string[]): SearchEvidenceStatus => {
  if (rows.some((row) => row.status === failStatus)) {
    return failStatus;
  }
  if (rows.some((row) => row.status === blockedStatus && row.obligation === mandatoryObligation)) {
    return blockedStatus;
  }
  // A missing row, a NOT RUN row and a blocked conditional row are all applicable and unexecuted.
  if (missingKeys.length > 0 || rows.some((row) => row.status === notRunStatus || row.status === blockedStatus)) {
    return notRunStatus;
  }
  if (rows.every((row) => row.status === notApplicableStatus)) {
    return notApplicableStatus;
  }
  // Zero mandatory evidence is never PASS, whatever the conditional rows say.
  return rows.some((row) => row.status === passStatus && row.obligation === mandatoryObligation)
    ? passStatus
    : notRunStatus;
};

/**
 * any FAIL → FAIL; else required BLOCKED → BLOCKED; else applicable NOT RUN or missing row → NOT RUN;
 * else every row a justified conditional N/A → N/A; else PASS only with mandatory passing evidence.
 * Counts, missing keys and the verdict all come from the one admitted snapshot.
 */
export const rollUpEvidence = (
  selection: SearchEvidenceSelection,
): Effect.Effect<SearchEvidenceRollUp, SearchEvidenceRejected> =>
  admit(selection).pipe(
    Effect.map(({ rows, selectedKeys }) => {
      const reportedKeys = new Set(rows.map((row) => row.key));
      const missingKeys = selectedKeys.filter((key) => !reportedKeys.has(key));
      const count = (status: SearchEvidenceStatus): number => rows.filter((row) => row.status === status).length;
      return {
        blocked: count(blockedStatus),
        failed: count(failStatus),
        missingKeys,
        notApplicable: count(notApplicableStatus),
        notRun: count(notRunStatus),
        passed: count(passStatus),
        status: statusOf(rows, missingKeys),
      };
    }),
  );
