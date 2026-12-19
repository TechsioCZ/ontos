import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { rollUpEvidence } from '../search-evidence/rollup.mts';
import type { SearchEvidenceBasis, SearchEvidenceSelectedScenario } from '../search-evidence/rollup.mts';
import {
  decodeSearchEvidenceFixtureManifest,
  decodeSearchEvidenceInventoryEntry,
  decodeSearchEvidenceLine,
  decodeSearchEvidenceRow,
  searchEvidenceRowKey,
} from '../search-evidence/schema.mts';
import type { SearchEvidenceInventoryEntrySchema, SearchEvidenceRowSchema } from '../search-evidence/schema.mts';

type EvidenceInput = typeof SearchEvidenceRowSchema.Encoded;
type EntryInput = typeof SearchEvidenceInventoryEntrySchema.Encoded;
type ScenarioRef = Pick<
  EntryInput,
  'boundary' | 'issue' | 'obligation' | 'scenarioId' | 'scopedFixtureRefs' | 'variant'
>;

/** What the trusted run manifest states per selected scenario, and the approved fixture records. */
interface RunManifest {
  readonly artifactRefsOf: (entry: EntryInput) => readonly string[];
  readonly basis: SearchEvidenceBasis;
  readonly disabledFeaturesOf: (entry: EntryInput) => SearchEvidenceSelectedScenario['disabledFeatures'];
}

const buildSha = '3f1c9a7e2b4d5f60718293a4b5c6d7e8f9012345';
const olderBuildSha = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567';
const runId = 'run-2041';
const configRevision = 'config-12';
const projectionRevision = 'projection-5';
const artifactRef = `artifacts/${runId}/native.jsonl`;
const capacityArtifactRef = `artifacts/${runId}/capacity-report.json`;
const capacityBoundary = 'CAPACITY';
const retailStorefront = 'retail-cz';
const wholesaleStorefront = 'wholesale-cz';
const listedRecord = 'product-0012';
const otherListedRecord = 'product-0044';
const completeOutcome = 'COMPLETE';
const contentFeature = 'content-suggestion-group';
const contentExemption = 'approved-content-exemption';
const timeoutReason = 'TIMEOUT_THRESHOLD_MISSED';
const mandatory = 'mandatory';
const conditional = 'conditional';
const pass = 'PASS';
const fail = 'FAIL';
const blockedStatus = 'BLOCKED';
const notRunStatus = 'NOT RUN';
const notApplicableStatus = 'N/A';
const refused = 'Failure';
const blank = ' ';

const declaredReasons = {
  BLOCKED: ['OWNER_PORT_MISSING'],
  FAIL: ['WRONG_ORDER'],
  'N/A': ['CONDITIONAL_FEATURE_DISABLED'],
  'NOT RUN': ['NOT_SELECTED'],
} as const;

const scenario = (issue: number, scenarioId: string) =>
  ({
    boundary: 'NATIVE_COMPOSITION',
    consumer: 'commerce-storefront',
    expectedRef: `expected/${scenarioId}.json`,
    fixtureId: 'czech-launch-catalog',
    fixtureRevision: 'r7',
    issue,
    routeOrOperation: 'storefront-product-search',
    scenarioId,
    scopedFixtureRefs: { locale: 'cs-CZ', storefront: retailStorefront, subjectClass: 'guest', tenant: 'tenant-a' },
    variant: 'default',
  }) as const;

const required = (issue: number, scenarioId: string) =>
  ({
    ...scenario(issue, scenarioId),
    obligation: mandatory,
    outcomeCodes: [completeOutcome],
    reasonCodes: declaredReasons,
  }) satisfies EntryInput;

const optional = (issue: number, scenarioId: string, conditionalFeature: string) =>
  ({
    ...scenario(issue, scenarioId),
    conditionalFeature,
    obligation: conditional,
    outcomeCodes: [completeOutcome],
    reasonCodes: declaredReasons,
  }) satisfies EntryInput;

/** The versioned inventory: obligations are declared here, never by a reported row. */
const exactSku = required(1676, 'H3-exact-sku-punctuation');
const morphology = required(1676, 'H3-czech-morphology');
const guestOpen = required(1704, 'H1-guest-hit-then-open');
const detailRecheck = required(1704, 'H1-open-detail-recheck');
const contentGroup = optional(1704, 'H1-content-group-suggestions', contentFeature);
const semanticRerank = optional(1822, 'J9-semantic-rerank', 'semantic-rerank');
const ocr = optional(1822, 'J9-ocr', 'ocr');
/** The same run also measures capacity, and serves a second storefront where Content stays enabled. */
const capacity = {
  ...required(1676, 'H3-capacity-p95'),
  boundary: capacityBoundary,
  reasonCodes: { ...declaredReasons, FAIL: [timeoutReason] },
} satisfies EntryInput;
const wholesaleContentGroup = {
  ...contentGroup,
  scopedFixtureRefs: { ...contentGroup.scopedFixtureRefs, storefront: wholesaleStorefront },
  variant: wholesaleStorefront,
} satisfies EntryInput;

const basis: SearchEvidenceBasis = { buildSha, configRevision, projectionRevision, runId };

/** This run wrote one artifact per boundary, and its configuration disables Content for retail only. */
const manifest: RunManifest = {
  artifactRefsOf: (entry) => [entry.boundary === capacityBoundary ? capacityArtifactRef : artifactRef],
  basis,
  disabledFeaturesOf: (entry) =>
    entry.scopedFixtureRefs.storefront === retailStorefront
      ? [{ feature: contentFeature, justificationRef: contentExemption }]
      : [],
};

/** The approved synthetic fixture: these records exist in it, and nothing else does. */
const fixtures = [
  { fixtureId: 'czech-launch-catalog', fixtureRevision: 'r7', recordRefs: [listedRecord, otherListedRecord] },
];

const run = (entry: ScenarioRef) =>
  ({
    ...scenario(entry.issue, entry.scenarioId),
    boundary: entry.boundary,
    buildSha,
    configRevision,
    obligation: entry.obligation,
    runId,
    scopedFixtureRefs: entry.scopedFixtureRefs,
    variant: entry.variant,
  }) as const;

const execution = {
  artifactRef,
  observedSafeFields: { fixtureRecordRefs: [listedRecord], outcomeCode: completeOutcome, total: 4 },
  ownerContractVersions: { catalog: 'v3' },
  projectionRevision,
} as const;

const passed = (entry: ScenarioRef) =>
  ({ ...run(entry), ...execution, caseCount: 4, status: pass }) satisfies EvidenceInput;

const failed = (entry: ScenarioRef) =>
  ({
    ...run(entry),
    ...execution,
    caseCount: 4,
    reasonCode: declaredReasons.FAIL[0],
    status: fail,
  }) satisfies EvidenceInput;

const blocked = (entry: ScenarioRef) =>
  ({
    ...run(entry),
    dependencyIssue: 1427,
    dependencyOwner: 'D25 navigation',
    reasonCode: declaredReasons.BLOCKED[0],
    status: blockedStatus,
    unblocksWhen: 'Detail recheck is exercised through the server BFF',
  }) satisfies EvidenceInput;

const notRun = (entry: ScenarioRef) =>
  ({ ...run(entry), reasonCode: declaredReasons['NOT RUN'][0], status: notRunStatus }) satisfies EvidenceInput;

const notApplicable = (entry: ScenarioRef, disabledFeature: string = contentFeature) =>
  ({
    ...run(entry),
    disabledFeature,
    justificationRef: contentExemption,
    obligation: conditional,
    reasonCode: declaredReasons['N/A'][0],
    status: notApplicableStatus,
  }) satisfies EvidenceInput;

const without = (input: EvidenceInput, field: string) =>
  Object.fromEntries(Object.entries(input).filter(([name]) => name !== field));

const decodeAll = (inputs: readonly EvidenceInput[]) =>
  Effect.all(inputs.map((input) => decodeSearchEvidenceRow(input))).pipe(Effect.orDie);

const decodeInventory = (inputs: readonly EntryInput[]) =>
  Effect.all(inputs.map((input) => decodeSearchEvidenceInventoryEntry(input))).pipe(Effect.orDie);

const decodeFixtures = Effect.all(fixtures.map((input) => decodeSearchEvidenceFixtureManifest(input))).pipe(
  Effect.orDie,
);

const selectionOf = (inventory: readonly EntryInput[], inputs: readonly EvidenceInput[], proven: RunManifest) =>
  Effect.all([decodeInventory(inventory), decodeAll(inputs), decodeFixtures]).pipe(
    Effect.map(([entries, rows, approved]) => ({
      basis: proven.basis,
      fixtures: approved,
      rows,
      scenarios: entries.map((entry, index) => {
        const declared = inventory[index] ?? entry;
        return {
          artifactRefs: proven.artifactRefsOf(declared),
          disabledFeatures: proven.disabledFeaturesOf(declared),
          entry,
          ownerContractVersions: { catalog: 'v3' },
        };
      }),
    })),
  );

const rollUp = (inventory: readonly EntryInput[], inputs: readonly EvidenceInput[], proven: RunManifest = manifest) =>
  selectionOf(inventory, inputs, proven).pipe(Effect.flatMap((selection) => rollUpEvidence(selection)));

const statusOf = (inventory: readonly EntryInput[], inputs: readonly EvidenceInput[]) =>
  rollUp(inventory, inputs).pipe(Effect.map((result) => result.status));

const rejectionOf = (
  inventory: readonly EntryInput[],
  inputs: readonly EvidenceInput[],
  proven: RunManifest = manifest,
) =>
  rollUp(inventory, inputs, proven).pipe(
    Effect.flip,
    Effect.map((rejection) => rejection.reason),
  );

const observing = (
  entry: ScenarioRef,
  observedSafeFields: EvidenceInput extends infer Row
    ? Row extends { observedSafeFields: infer Fields }
      ? Fields
      : never
    : never,
) => ({ ...passed(entry), observedSafeFields }) satisfies EvidenceInput;

const outcomesOf = (attempts: readonly Effect.Effect<unknown, unknown>[]) =>
  Effect.all(attempts.map((attempt) => Effect.exit(attempt))).pipe(
    Effect.map((exits) => exits.map((exit) => exit._tag)),
  );

const refusalsOf = (inputs: readonly unknown[]) => outcomesOf(inputs.map((input) => decodeSearchEvidenceRow(input)));

const encodeLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const lineOutcomesOf = (inputs: readonly unknown[]) =>
  outcomesOf(inputs.map((input) => encodeLine(input).pipe(Effect.flatMap((line) => decodeSearchEvidenceLine(line)))));

describe('Search evidence roll-up', () => {
  it.effect('any FAIL is FAIL, even next to blocked and unexecuted rows', () =>
    Effect.gen(function* anyFail() {
      const status = yield* statusOf(
        [guestOpen, detailRecheck, morphology, exactSku],
        [passed(guestOpen), blocked(detailRecheck), notRun(morphology), failed(exactSku)],
      );
      expect(status).toBe(fail);
    }),
  );

  it.effect('without a FAIL, a required BLOCKED row is BLOCKED', () =>
    Effect.gen(function* requiredBlocked() {
      const result = yield* rollUp(
        [guestOpen, detailRecheck, morphology],
        [passed(guestOpen), blocked(detailRecheck), notRun(morphology)],
      );
      expect(result).toMatchObject({ blocked: 1, failed: 0, notRun: 1, passed: 1, status: blockedStatus });
    }),
  );

  it.effect('otherwise an unexecuted, missing or blocked conditional row is NOT RUN', () =>
    Effect.gen(function* unexecuted() {
      expect(yield* statusOf([guestOpen, exactSku], [passed(guestOpen), notRun(exactSku)])).toBe(notRunStatus);
      expect(yield* statusOf([guestOpen, ocr], [passed(guestOpen), blocked(ocr)])).toBe(notRunStatus);
      const result = yield* rollUp([guestOpen, exactSku], [passed(guestOpen)]);
      expect(result).toMatchObject({ missingKeys: [searchEvidenceRowKey(exactSku)], passed: 1, status: notRunStatus });
    }),
  );

  it.effect('is PASS only when every applicable row passed and mandatory evidence exists', () =>
    Effect.gen(function* allPassed() {
      const status = yield* statusOf(
        [guestOpen, exactSku, contentGroup],
        [passed(guestOpen), passed(exactSku), notApplicable(contentGroup)],
      );
      expect(status).toBe(pass);
    }),
  );

  it.effect('zero mandatory evidence is never PASS', () =>
    Effect.gen(function* noMandatoryEvidence() {
      expect(yield* statusOf([semanticRerank], [passed(semanticRerank)])).toBe(notRunStatus);
      expect(
        yield* statusOf([semanticRerank, contentGroup], [passed(semanticRerank), notApplicable(contentGroup)]),
      ).toBe(notRunStatus);
      expect(yield* statusOf([contentGroup], [notApplicable(contentGroup)])).toBe(notApplicableStatus);
    }),
  );

  it.effect('a row cannot restate the obligation the inventory declares', () =>
    Effect.gen(function* selfGrading() {
      const mismatch = 'OBLIGATION_MISMATCH';
      const inventory = [guestOpen, detailRecheck];
      const relabelled = { ...detailRecheck, obligation: conditional } as const;
      expect(yield* rejectionOf(inventory, [passed(guestOpen), notApplicable(relabelled)])).toBe(mismatch);
      expect(yield* rejectionOf(inventory, [passed(guestOpen), blocked(relabelled)])).toBe(mismatch);
      expect(yield* rejectionOf([semanticRerank], [passed({ ...semanticRerank, obligation: mandatory })])).toBe(
        mismatch,
      );
    }),
  );

  it.effect('N/A is refused for an enabled feature and for a feature the inventory does not name', () =>
    Effect.gen(function* activeRequirement() {
      const inapplicable = 'INAPPLICABLE_CLAIM_REFUSED';
      const inventory = [guestOpen, contentGroup];
      const rows = [passed(guestOpen), notApplicable(contentGroup)];
      expect(yield* rejectionOf(inventory, rows, { ...manifest, disabledFeaturesOf: () => [] })).toBe(inapplicable);
      expect(yield* rejectionOf(inventory, [passed(guestOpen), notApplicable(contentGroup, 'ocr')])).toBe(inapplicable);
      const previousClaim = { ...notApplicable(contentGroup), justificationRef: 'config-11#groups.content=enabled' };
      expect(yield* rejectionOf(inventory, [passed(guestOpen), previousClaim])).toBe(inapplicable);
      expect(yield* statusOf(inventory, rows)).toBe(pass);
    }),
  );

  it.effect('a feature disabled for one storefront does not make the other storefront N/A', () =>
    Effect.gen(function* oppositeContentSettings() {
      const inventory = [guestOpen, contentGroup, wholesaleContentGroup];
      const rejection = yield* rollUp(inventory, [
        passed(guestOpen),
        notApplicable(contentGroup),
        notApplicable(wholesaleContentGroup),
      ]).pipe(Effect.flip);
      expect(rejection).toMatchObject({
        keys: [searchEvidenceRowKey(wholesaleContentGroup)],
        reason: 'INAPPLICABLE_CLAIM_REFUSED',
      });
      const result = yield* rollUp(inventory, [
        passed(guestOpen),
        notApplicable(contentGroup),
        passed(wholesaleContentGroup),
      ]);
      expect(result).toMatchObject({ notApplicable: 1, passed: 2, status: pass });
    }),
  );

  it.effect('a capacity row cannot cite the native artifact its sibling produced in the same run', () =>
    Effect.gen(function* siblingArtifact() {
      const inventory = [exactSku, capacity];
      const rejection = yield* rollUp(inventory, [passed(exactSku), passed(capacity)]).pipe(Effect.flip);
      expect(rejection).toMatchObject({ keys: [searchEvidenceRowKey(capacity)], reason: 'STALE_ARTIFACT' });
      const measured = { ...passed(capacity), artifactRef: capacityArtifactRef };
      expect(yield* statusOf(inventory, [passed(exactSku), measured])).toBe(pass);
      expect(yield* rejectionOf(inventory, [{ ...passed(exactSku), artifactRef: capacityArtifactRef }, measured])).toBe(
        'STALE_ARTIFACT',
      );
    }),
  );

  it.effect('admits a record reference only from the approved fixture and an outcome only from the inventory', () =>
    Effect.gen(function* unlistedObservations() {
      const unsafe = 'UNSAFE_OBSERVATION';
      const queryHash = 'c0535e4be2b79ffd93291305436bf889314e4a3faec05ecffcbb7df31ad9e51a';
      expect(yield* rejectionOf([exactSku], [observing(exactSku, { fixtureRecordRefs: ['boty'] })])).toBe(unsafe);
      expect(yield* rejectionOf([exactSku], [observing(exactSku, { fixtureRecordRefs: [queryHash] })])).toBe(unsafe);
      expect(yield* rejectionOf([exactSku], [observing(exactSku, { fixtureRecordRefs: [listedRecord, 'boty'] })])).toBe(
        unsafe,
      );
      expect(yield* rejectionOf([exactSku], [observing(exactSku, { outcomeCode: 'CUSTOMER_SEARCHED_BOTY' })])).toBe(
        unsafe,
      );
      expect(
        yield* rejectionOf(
          [{ ...exactSku, outcomeCodes: [] }],
          [observing(exactSku, { outcomeCode: completeOutcome })],
        ),
      ).toBe(unsafe);
      const status = yield* statusOf(
        [exactSku],
        [observing(exactSku, { fixtureRecordRefs: [otherListedRecord], outcomeCode: completeOutcome })],
      );
      expect(status).toBe(pass);
    }),
  );

  it.effect('requires a single approved fixture revision even when no record references are observed', () =>
    Effect.gen(function* requireFixture() {
      const selection = yield* selectionOf(
        [exactSku],
        [observing(exactSku, { outcomeCode: completeOutcome })],
        manifest,
      );
      const other = selection.fixtures.map((fixture) => ({ ...fixture, recordRefs: ['unapproved'] }));
      for (const approved of [[], [...selection.fixtures, ...other]]) {
        const rejected = yield* rollUpEvidence({ ...selection, fixtures: approved }).pipe(Effect.flip);
        expect(rejected.reason).toBe('FIXTURE_MISMATCH');
      }
      const missing = yield* selectionOf([exactSku], [notRun(exactSku)], manifest);
      expect((yield* rollUpEvidence({ ...missing, fixtures: [] })).status).toBe(notRunStatus);
    }),
  );

  it.effect('requires the exact owner contracts pinned for each executed scenario, not its sibling’s', () =>
    Effect.gen(function* requireContracts() {
      const selection = yield* selectionOf([guestOpen, exactSku], [passed(guestOpen), failed(exactSku)], manifest);
      for (const pins of [undefined, { catalog: 'v2' }, { assortment: 'v3' }, { assortment: 'v1', catalog: 'v3' }]) {
        const scenarios = selection.scenarios.map((selected) => {
          if (selected.entry.scenarioId !== exactSku.scenarioId) {
            return selected;
          }
          const { ownerContractVersions: _versions, ...unpinned } = selected;
          return pins === undefined ? unpinned : { ...unpinned, ownerContractVersions: pins };
        });
        const rejection = yield* rollUpEvidence({ ...selection, scenarios }).pipe(Effect.flip);
        expect(rejection).toMatchObject({ keys: [searchEvidenceRowKey(exactSku)], reason: 'STALE_ARTIFACT' });
      }
    }),
  );

  it.effect('only the reason codes declared for the reported status are admitted', () =>
    Effect.gen(function* reasonAdmission() {
      const inventedReason = 'BOTY';
      const rejection = yield* rollUp([exactSku], [{ ...failed(exactSku), reasonCode: inventedReason }]).pipe(
        Effect.flip,
      );
      const undeclared = 'UNDECLARED_REASON';
      expect(rejection).toMatchObject({ keys: [searchEvidenceRowKey(exactSku)], reason: undeclared });
      expect(String(rejection)).not.toContain(inventedReason);
      expect(yield* statusOf([exactSku], [failed(exactSku)])).toBe(fail);
      const [wrongStatus] = declaredReasons['N/A'];
      expect(yield* rejectionOf([exactSku], [{ ...failed(exactSku), reasonCode: wrongStatus }])).toBe(undeclared);
      expect(yield* rejectionOf([exactSku], [{ ...blocked(exactSku), reasonCode: wrongStatus }])).toBe(undeclared);
      expect(yield* rejectionOf([exactSku], [{ ...notRun(exactSku), reasonCode: wrongStatus }])).toBe(undeclared);
      expect(
        yield* rejectionOf([contentGroup], [{ ...notApplicable(contentGroup), reasonCode: declaredReasons.FAIL[0] }]),
      ).toBe(undeclared);
    }),
  );

  it.effect('mutating a row in place after admission cannot change the verdict', () =>
    Effect.gen(function* mutatedAfterAdmission() {
      const selection = yield* selectionOf([detailRecheck], [blocked(detailRecheck)], manifest);
      const row = yield* decodeSearchEvidenceRow(blocked(detailRecheck));
      const verdict = rollUpEvidence({ ...selection, rows: [row] });
      Object.assign(row, { status: pass });
      expect(row.status).toBe(pass);
      expect(yield* verdict).toMatchObject({ blocked: 1, passed: 0, status: blockedStatus });
    }),
  );

  it.effect('a timeout is a FAIL only with an attempted case, even with no observations', () =>
    Effect.gen(function* timedOut() {
      const attempted = {
        ...failed(capacity),
        artifactRef: capacityArtifactRef,
        caseCount: 1,
        observedSafeFields: {},
        reasonCode: timeoutReason,
      };
      expect(yield* refusalsOf([{ ...attempted, caseCount: 0 }])).toEqual([refused]);
      expect(yield* statusOf([capacity], [attempted])).toBe(fail);
    }),
  );

  it.effect('evidence swapped into the caller array after admission never counts', () =>
    Effect.gen(function* swappedAfterAdmission() {
      const selection = yield* selectionOf(
        [guestOpen, detailRecheck],
        [passed(guestOpen), blocked(detailRecheck)],
        manifest,
      );
      const rows = [...selection.rows];
      const scenarios = [...selection.scenarios];
      const verdict = rollUpEvidence({ ...selection, rows, scenarios });
      rows.splice(1, 1, ...(yield* decodeAll([passed(exactSku)])));
      scenarios.splice(1, 1);
      expect(yield* verdict).toEqual({
        blocked: 1,
        failed: 0,
        missingKeys: [],
        notApplicable: 0,
        notRun: 0,
        passed: 1,
        status: blockedStatus,
      });
    }),
  );

  it.effect('rejects duplicate ids, in the reported rows and in the inventory', () =>
    Effect.gen(function* duplicates() {
      const duplicate = 'DUPLICATE_ROW';
      expect(yield* rejectionOf([exactSku], [passed(exactSku), failed(exactSku)])).toBe(duplicate);
      expect(yield* rejectionOf([exactSku, exactSku], [passed(exactSku)])).toBe(duplicate);
    }),
  );

  it.effect('does not disclose unselected keys in row rejections', () =>
    Effect.gen(function* privateKeys() {
      const sentinel = 'private-query-sentinel';
      const foreign = { ...passed(exactSku), variant: sentinel };
      const unexpected = yield* rollUp([exactSku], [foreign]).pipe(Effect.flip);
      const duplicate = yield* rollUp([exactSku], [foreign, foreign]).pipe(Effect.flip);
      expect(unexpected).toMatchObject({ keys: [], reason: 'UNEXPECTED_ROW' });
      expect(duplicate).toMatchObject({ keys: [], reason: 'DUPLICATE_ROW' });
      expect(String(unexpected)).not.toContain(sentinel);
      expect(String(duplicate)).not.toContain(sentinel);
    }),
  );

  it.effect('rejects rows of any status from another build, run or configuration', () =>
    Effect.gen(function* staleArtifacts() {
      const fresh = passed(exactSku);
      const stale = 'STALE_ARTIFACT';
      const olderConfig = 'config-11';
      expect(yield* rejectionOf([exactSku], [{ ...fresh, buildSha: olderBuildSha }])).toBe(stale);
      expect(yield* rejectionOf([exactSku], [{ ...fresh, runId: 'run-2040' }])).toBe(stale);
      expect(yield* rejectionOf([exactSku], [{ ...fresh, configRevision: olderConfig }])).toBe(stale);
      expect(yield* rejectionOf([contentGroup], [{ ...notApplicable(contentGroup), runId: 'run-2040' }])).toBe(stale);
      expect(
        yield* rejectionOf([contentGroup], [{ ...notApplicable(contentGroup), configRevision: olderConfig }]),
      ).toBe(stale);
      expect(yield* rejectionOf([detailRecheck], [{ ...blocked(detailRecheck), buildSha: olderBuildSha }])).toBe(stale);
    }),
  );

  it.effect('rejects an executed row for an older generation or a foreign artifact in the current run', () =>
    Effect.gen(function* wrongGeneration() {
      const fresh = passed(exactSku);
      const stale = 'STALE_ARTIFACT';
      expect(yield* rejectionOf([exactSku], [{ ...fresh, projectionRevision: 'projection-4' }])).toBe(stale);
      expect(yield* rejectionOf([exactSku], [{ ...fresh, artifactRef: 'artifacts/run-2040/native.jsonl' }])).toBe(
        stale,
      );
    }),
  );

  it.effect('rejects a row measured on another fixture, scope or route than the inventory names', () =>
    Effect.gen(function* wrongFixture() {
      const fresh = passed(exactSku);
      const mismatch = 'FIXTURE_MISMATCH';
      expect(yield* rejectionOf([exactSku], [{ ...fresh, fixtureRevision: 'r6' }])).toBe(mismatch);
      expect(
        yield* rejectionOf(
          [exactSku],
          [{ ...fresh, scopedFixtureRefs: { ...fresh.scopedFixtureRefs, tenant: 'tenant-b' } }],
        ),
      ).toBe(mismatch);
      expect(yield* rejectionOf([exactSku], [{ ...fresh, routeOrOperation: 'storefront-suggest' }])).toBe(mismatch);
    }),
  );

  it.effect('rejects an empty selection and rows outside the selection', () =>
    Effect.gen(function* emptyOrForeign() {
      expect(yield* rejectionOf([], [])).toBe('EMPTY_SELECTION');
      expect(yield* rejectionOf([guestOpen], [passed(exactSku)])).toBe('UNEXPECTED_ROW');
    }),
  );
});

describe('Search evidence row schema', () => {
  it('keys a row by consumer, issue, scenario, variant and boundary', () => {
    expect(searchEvidenceRowKey(exactSku)).toBe(
      `commerce-storefront/#1676/${exactSku.scenarioId}/default/NATIVE_COMPOSITION`,
    );
  });

  it.effect('refuses a key part that contains the key separator, in rows and in the inventory', () =>
    Effect.gen(function* ambiguousKey() {
      const split = { ...passed(guestOpen), scenarioId: 'H1/open', variant: 'guest' };
      const shifted = { ...passed(guestOpen), scenarioId: 'H1', variant: 'open/guest' };
      expect(searchEvidenceRowKey(split)).toBe(searchEvidenceRowKey(shifted));
      expect(yield* refusalsOf([split, shifted, { ...passed(guestOpen), consumer: 'commerce/storefront' }])).toEqual([
        refused,
        refused,
        refused,
      ]);
      const entries = yield* outcomesOf([
        decodeSearchEvidenceInventoryEntry({ ...guestOpen, scenarioId: split.scenarioId }),
      ]);
      expect(entries).toEqual([refused]);
    }),
  );

  it.effect('accepts each of the five statuses with its own required facts', () =>
    Effect.gen(function* fiveStatuses() {
      const rows = yield* decodeAll([
        passed(guestOpen),
        failed(exactSku),
        blocked(detailRecheck),
        notRun(morphology),
        notApplicable(contentGroup),
      ]);
      expect(rows.map((row) => row.status)).toEqual([pass, fail, blockedStatus, notRunStatus, notApplicableStatus]);
    }),
  );

  it.effect('N/A is refused for a mandatory row and without a real justification', () =>
    Effect.gen(function* unjustifiedNotApplicable() {
      const justified = notApplicable(contentGroup);
      const refusals = yield* refusalsOf([
        { ...justified, obligation: mandatory },
        without(justified, 'justificationRef'),
        { ...justified, justificationRef: blank },
        { ...justified, disabledFeature: blank },
        { ...justified, reasonCode: blank },
      ]);
      expect(refusals).toEqual([refused, refused, refused, refused, refused]);
    }),
  );

  it.effect('requires owner versions, a real observation for PASS and a named prerequisite for BLOCKED', () =>
    Effect.gen(function* missingFacts() {
      const refusals = yield* refusalsOf([
        { ...passed(exactSku), ownerContractVersions: {} },
        { ...failed(exactSku), ownerContractVersions: {} },
        { ...passed(exactSku), observedSafeFields: {} },
        { ...passed(exactSku), caseCount: 0 },
        without(blocked(guestOpen), 'dependencyOwner'),
        { ...blocked(guestOpen), dependencyOwner: blank },
        { ...blocked(guestOpen), unblocksWhen: blank },
        without(notRun(exactSku), 'runId'),
      ]);
      expect(refusals).toEqual(Array.from({ length: 8 }, () => refused));
    }),
  );

  it.effect('observations are a closed set of safe fields: no raw query, no provider trace, no payload text', () =>
    Effect.gen(function* unsafeObservations() {
      const row = passed(exactSku);
      const refusals = yield* refusalsOf([
        { ...row, observedSafeFields: { ...row.observedSafeFields, rawCustomerQuery: 'boty na doma' } },
        { ...row, observedSafeFields: { ...row.observedSafeFields, providerTrace: 'embed:0.83;rerank:0.41' } },
        { ...row, observedSafeFields: { fixtureRecordRefs: ['boty na doma'] } },
        { ...row, observedSafeFields: { outcomeCode: 'customer searched for boty' } },
      ]);
      expect(refusals).toEqual([refused, refused, refused, refused]);
    }),
  );

  it.effect('does not disclose unknown property names in decode errors', () =>
    Effect.gen(function* privateProperty() {
      const sentinel = 'private query sentinel';
      const row = { ...notRun(exactSku), [sentinel]: true };
      const line = yield* encodeLine(row);
      const rowError = yield* decodeSearchEvidenceRow(row).pipe(Effect.flip);
      const lineError = yield* decodeSearchEvidenceLine(line).pipe(Effect.flip);
      expect(String(rowError)).not.toContain(sentinel);
      expect(String(lineError)).not.toContain(sentinel);
    }),
  );

  it.effect('one JSON line is one row, and an unknown property is refused in a row and in a line', () =>
    Effect.gen(function* strictLine() {
      const row = notRun(exactSku);
      const withExitCode = { ...row, suiteExitCode: 0 };
      expect(yield* lineOutcomesOf([row, withExitCode])).toEqual(['Success', refused]);
      expect(yield* refusalsOf([withExitCode])).toEqual([refused]);
    }),
  );
});
