import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { evaluationCohorts } from '../search-evidence/cohorts.mts';
import { commerceAcceptanceScenariosH, coreAcceptanceScenariosH } from '../search-evidence/inventory-h.mts';
import {
  acceptanceInventoryJ,
  acceptanceInventoryJRevision,
  acceptanceScenariosJ,
} from '../search-evidence/inventory-j.mts';
import { rollUpEvidence } from '../search-evidence/rollup.mts';
import {
  decodeSearchEvidenceFixtureManifest,
  decodeSearchEvidenceInventoryEntry,
  decodeSearchEvidenceRow,
  searchEvidenceRowKey,
} from '../search-evidence/schema.mts';

type Entry = (typeof acceptanceInventoryJ)[number];

const processingFile = 'search-representation-processing.test.ts';
const coreIntegration = 'core-search-integration';
const ownerSetScenario = 'J9-OWNER-SET';
const recoveryScenario = 'J9-RECOVERY';
const modePolicyScenario = 'J2-MODE-POLICY';
const planningFile = 'search-planning.test.ts';
const retrievalFile = 'search-retrieval.test.ts';
const coverageFile = 'search-coverage.test.ts';
const relationsFile = 'search-relations.test.ts';
const artifactRef = 'j9-fixture-artifact';
const basis = {
  buildSha: 'a'.repeat(40),
  configRevision: 'd26-fixture-v1',
  projectionRevision: 'fixture-projection',
  runId: 'j9-inventory-test',
};
type TestObservations =
  | { readonly total: number }
  | { readonly ownerSet: Readonly<Record<string, number>> }
  | { readonly outcomeCode: string }
  | { readonly recovery: Readonly<Record<string, number | string>> };
const decodePass = (reported: Entry, observedSafeFields: TestObservations) => {
  const { outcomeCodes: _outcomeCodes, reasonCodes: _reasonCodes, ...scenario } = reported;
  return decodeSearchEvidenceRow({
    ...scenario,
    ...basis,
    artifactRef,
    caseCount: 1,
    observedSafeFields,
    ownerContractVersions: { fixture: 'v1' },
    status: 'PASS',
  });
};
const observe = (
  entry: Entry,
  reported: Entry = entry,
  observedSafeFields?: TestObservations,
  recordRefs: readonly string[] = [],
) =>
  Effect.gen(function* executeFixtureEvidence() {
    const row = yield* decodePass(reported, observedSafeFields ?? { total: 1 }).pipe(Effect.orDie);
    const selected = yield* decodeSearchEvidenceInventoryEntry(entry).pipe(Effect.orDie);
    const fixture = yield* decodeSearchEvidenceFixtureManifest({
      fixtureId: entry.fixtureId,
      fixtureRevision: entry.fixtureRevision,
      recordRefs,
    }).pipe(Effect.orDie);
    return yield* rollUpEvidence({
      basis,
      fixtures: [fixture],
      rows: [row],
      scenarios: [
        {
          artifactRefs: [artifactRef],
          disabledFeatures: [],
          entry: selected,
          ownerContractVersions: { fixture: 'v1' },
        },
      ],
    });
  });

const referenceFormats = {
  csv: 'csv-cells',
  docx: 'docx-text',
  html: 'html-text',
  jpeg: 'jpeg-ocr',
  odt: 'odt-text',
  'pdf-scan': 'pdf-no-text-ocr',
  'pdf-text': 'pdf-text-layer',
  png: 'png-ocr',
  pptx: 'pptx-text',
  txt: 'txt-text',
  webp: 'webp-ocr',
  xlsx: 'xlsx-cells',
};

const approvedProfiles = {
  ...referenceFormats,
  'complete-read': 'owner-certified-set',
  document: 'deterministic-txt-csv',
  exact: 'exact-owner-lookup',
  hybrid: 'configured-membership',
  lexical: 'lexical-baseline',
  'lexical-en': 'lexical-baseline-en-us',
  lifecycle: 'source-processing-recovery',
  'pdf-cell': 'pdf-verified-cell',
  'pdf-compare-combined': 'pdf-comparison-combined',
  'pdf-compare-text': 'pdf-comparison-text-ocr',
  'pdf-compare-visual': 'pdf-comparison-visual',
  'pdf-partial': 'pdf-ready-text-pending-visual',
  planning: 'bounded-plan-validation',
  relations: 'authorized-traversal',
  visual: 'visual-retrieval',
};

const consumers = ['commerce', 'core', 'ontos'];
const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${String(index + 1).padStart(2, '0')}`);

const scenarioFor = (consumer: string, scenarioId: string, profile?: string) => {
  const row = acceptanceInventoryJ.find(
    (entry) =>
      entry.consumer === consumer &&
      entry.scenarioId === scenarioId &&
      (profile === undefined || entry.routeOrOperation === profile),
  );
  return row === undefined ? Effect.fail(`Missing ${consumer} ${scenarioId}`) : Effect.succeed(row);
};

const verifyOutcome = (consumer: string, scenarioId: string, codes: readonly string[]) =>
  Effect.gen(function* verifyReportedOutcome() {
    const entry = yield* scenarioFor(consumer, scenarioId);
    expect(entry.outcomeCodes).toEqual(codes);
    expect((yield* observe(entry).pipe(Effect.flip)).reason).toBe('UNSAFE_OBSERVATION');
    yield* Effect.forEach(
      codes,
      (code) =>
        observe(entry, entry, { outcomeCode: code }).pipe(Effect.map((result) => expect(result.passed).toBe(1))),
      { discard: true },
    );
    const undeclared = consumer === 'commerce' && ['J7-04', 'J8-08'].includes(scenarioId) ? 'INCOMPLETE' : 'UNDECLARED';
    expect((yield* observe(entry, entry, { outcomeCode: undeclared }).pipe(Effect.flip)).reason).toBe(
      'UNSAFE_OBSERVATION',
    );
  });

const verifyConsumerEvidence = (consumer: string) =>
  Effect.gen(function* verifyReportedEvidence() {
    const english = yield* scenarioFor(consumer, 'H5-R04');
    expect(english.scopedFixtureRefs.locale).toBe('en-US');
    expect((yield* observe(english)).passed).toBe(1);
    expect(
      (yield* observe(english, {
        ...english,
        scopedFixtureRefs: { ...english.scopedFixtureRefs, locale: 'cs-CZ' },
      }).pipe(Effect.flip)).reason,
    ).toBe('FIXTURE_MISMATCH');
    const pdf = yield* scenarioFor(consumer, 'J3-04');
    const csv = yield* scenarioFor(consumer, 'J5-FORMAT', 'csv-cells');
    expect((yield* observe(pdf)).passed).toBe(1);
    expect(
      (yield* observe(pdf, { ...pdf, fixtureId: csv.fixtureId, scopedFixtureRefs: csv.scopedFixtureRefs }).pipe(
        Effect.flip,
      )).reason,
    ).toBe('FIXTURE_MISMATCH');
    const completeReadOutcomes = consumer === 'commerce' ? ['UNAVAILABLE'] : ['INCOMPLETE'];
    const outcomes = {
      'H5-R09': ['UNAVAILABLE'],
      'J1-04': [consumer === 'commerce' ? 'INVALID' : 'CLARIFICATION'],
      'J1-05': [consumer === 'commerce' ? 'INVALID' : 'UNSUPPORTED_OPERATION'],
      'J7-03': completeReadOutcomes,
      'J7-04': completeReadOutcomes,
      'J8-08': completeReadOutcomes,
    };
    yield* Effect.forEach(
      Object.entries(outcomes),
      ([scenarioId, codes]) => verifyOutcome(consumer, scenarioId, codes),
      { discard: true },
    );
    const exhausted = yield* scenarioFor(consumer, 'J7-04');
    const traversal = yield* scenarioFor(consumer, 'J8-08');
    expect(traversal.expectedRef).toContain('A traversal limit is not completeness evidence.');
    expect(traversal.boundary).toBe(consumer === 'core' ? 'UNIT_REFERENCE' : 'NATIVE_COMPOSITION');
    const expectedDisclosure =
      consumer === 'commerce'
        ? /retryable unavailability; disclose no partial rows, totals or internal omission metadata/u
        : /still-authorized verified rows with explicit incompleteness, safe continuation or restart, and no complete total/u;
    expect(exhausted.expectedRef).toMatch(expectedDisclosure);
    expect(traversal.expectedRef).toMatch(expectedDisclosure);
  });

const verifyPdfEvidence = (consumer: string, scenarios: typeof acceptanceScenariosJ, sourceOwner?: string) => {
  const cellAssertions = {
    'J3-04': 'actual cell locus',
    'J6-02': 'content predicate matches the verified 120000 CZK cell',
    'J6-05': 'distinct source rows and cells',
  };
  for (const [scenarioId, assertion] of Object.entries(cellAssertions)) {
    const cell = scenarios.find(({ entry }) => entry.scenarioId === scenarioId);
    expect(cell?.entry.fixtureId).toBe(`synthetic-j9-${consumer}-pdf-cell`);
    if (consumer === 'core') {
      expect(cell?.blocker).toBeUndefined();
    } else {
      expect(cell?.blocker).toMatchObject({ dependencyIssue: 1818, dependencyOwner: sourceOwner });
      expect(cell?.blocker?.unblocksWhen).toContain(assertion);
    }
  }
  for (const scenarioId of ['J4-03', 'J6-01']) {
    const scan = scenarios.find(({ entry }) => entry.scenarioId === scenarioId);
    expect(scan?.entry.fixtureId).toBe(`synthetic-j9-${consumer}-pdf-scan`);
    expect(scan?.entry.routeOrOperation).toBe(referenceFormats['pdf-scan']);
    expect(scan?.blocker?.unblocksWhen).toContain('OCR');
  }
};

const verifyDocumentCases = (consumer: string, scenarios: typeof acceptanceScenariosJ) => {
  const partial = scenarios.find(({ entry }) => entry.scenarioId === 'J5-02');
  expect(partial?.entry.fixtureId).toBe(`synthetic-j9-${consumer}-pdf-partial`);
  expect(partial?.entry.expectedRef).toMatch(
    /only READY text evidence.*PENDING visual evidence is not used or claimed/u,
  );
  if (consumer === 'core') {
    expect(partial?.blocker).toBeUndefined();
  } else {
    expect(partial?.blocker).toMatchObject({
      dependencyOwner: consumer === 'commerce' ? 'Commerce / D23 Content source owner' : 'OntOS document source owner',
    });
  }
  if (consumer !== 'core') {
    expect(partial?.blocker?.unblocksWhen).toContain('authorized PDF source');
  }
  verifyPdfEvidence(consumer, scenarios, partial?.blocker?.dependencyOwner);
};

const formatLoci = new Map([
  ['csv', 'CSV cell by record and column'],
  ['html', 'visible HTML text by element reference and UTF-16 source span'],
  ['txt', 'UTF-16 text span'],
]);

const verifyDeterministicFormat = (
  consumer: string,
  format: string,
  row: (typeof acceptanceScenariosJ)[number] | undefined,
) => {
  if (row === undefined) {
    throw new Error(`Missing ${consumer} ${format} scenario`);
  }
  const locus = formatLoci.get(format);
  expect(row.entry.expectedRef).toContain(locus);
  if (consumer === 'core') {
    expect(row.blocker).toBeUndefined();
    expect(row.entry.boundary).toBe('UNIT_REFERENCE');
    expect(row.entry.expectedRef).toMatch(/governed .* fixture bytes.*publish and read READY text/u);
    if (format === 'html') {
      expect(row.entry.expectedRef).toMatch(/host.*tokenizer/iu);
    }
    expect(row.proof).toEqual({
      files: ['search-representations.test.ts', processingFile],
      suiteId: 'core-search-unit',
    });
  } else {
    expect(row.blocker).toMatchObject({
      dependencyIssue: 1818,
      dependencyOwner: consumer === 'commerce' ? 'Commerce / D23 Content source owner' : 'OntOS document source owner',
    });
    expect(row.blocker?.unblocksWhen).toContain(
      'authorized owner connector serve current permitted bytes and revision',
    );
    expect(row.blocker?.unblocksWhen).toContain('publish the deterministically extracted representation');
    expect(row.entry.boundary).toBe('NATIVE_COMPOSITION');
    if (format === 'html') {
      expect(row.blocker?.unblocksWhen).toMatch(/host.*tokenizer/iu);
    }
    expect(row.blocker?.unblocksWhen).toContain(`verify the source and ${locus} with a scoped native read`);
    expect(row.proof).toEqual({ files: [] });
  }
};

describe('Branch J acceptance inventory', () => {
  it.effect('declares unique schema-valid rows for every GOLD BDD scenario per consumer', () =>
    Effect.gen(function* verifyInventory() {
      const rows = yield* Effect.all(acceptanceInventoryJ.map((entry) => decodeSearchEvidenceInventoryEntry(entry)));
      const combined = [
        ...rows,
        ...[...commerceAcceptanceScenariosH, ...coreAcceptanceScenariosH].map(({ entry }) => entry),
      ];
      expect(new Set(combined.map(searchEvidenceRowKey)).size).toBe(combined.length);
      expect(rows.map(searchEvidenceRowKey)).toContain('commerce/#1815/J2-01/provider/NATIVE_COMPOSITION');
      const counts = [9, 7, 7, 7, 7, 6, 7, 8, 8];
      const expected = counts.flatMap((count, index) =>
        ids(`J${index + 1}-`, count).map((scenarioId) => ({ issue: 1814 + index, scenarioId })),
      );
      yield* Effect.forEach(
        [...expected, ...ids('H5-R', 9).map((scenarioId) => ({ issue: 1708, scenarioId }))],
        ({ issue, scenarioId }) =>
          Effect.sync(() => {
            const matching = rows.filter((entry) => entry.issue === issue && entry.scenarioId === scenarioId);
            expect([...new Set(matching.map(({ consumer }) => consumer))].toSorted()).toEqual(consumers);
          }),
      );
    }),
  );

  it.effect(
    'can report semantic, OCR, visual, quality, cost and ablation obligations only as blocked while the provider is missing',
    () =>
      Effect.gen(function* verifyProviderBlockers() {
        const requiredIds = [
          'J1-06',
          'J1-09',
          ...ids('J2-', 6),
          'J2-RECALL',
          'J3-01',
          'J3-06',
          'J4-01',
          'J4-03',
          'J4-05',
          'J4-07',
          'J6-01',
          'J6-03',
          'J9-01',
          'J9-02',
          'J9-08',
          'J9-IMAGE',
          'J9-COST',
          'J9-ABLATION',
        ];
        const requiredVariants = [
          ...requiredIds.map((scenarioId) => [scenarioId, undefined] as const),
          ...['jpeg-ocr', 'png-ocr', 'webp-ocr', 'pdf-no-text-ocr'].map((profile) => ['J5-FORMAT', profile] as const),
          ...['text-ocr', 'visual', 'combined'].map((path) => ['J6-06', `pdf-comparison-${path}`] as const),
        ];
        const required = requiredVariants.flatMap(([scenarioId, profile]) => {
          const matching = acceptanceScenariosJ.filter(
            ({ entry }) =>
              entry.scenarioId === scenarioId && (profile === undefined || entry.routeOrOperation === profile),
          );
          expect(matching.map(({ entry }) => entry.consumer).toSorted()).toEqual(consumers);
          return matching;
        });
        for (const { entry } of acceptanceScenariosJ) {
          expect(entry.obligation).toBe('mandatory');
          expect(entry.reasonCodes['N/A']).toEqual([]);
        }
        yield* Effect.all(
          required.map(({ blocker, entry }) => {
            expect(blocker?.dependencyOwner).toMatch(/approved provider/u);
            expect(blocker?.unblocksWhen).toMatch(/\S/u);
            const { outcomeCodes: _outcomeCodes, reasonCodes: _reasonCodes, ...scenario } = entry;
            return decodeSearchEvidenceRow({
              ...scenario,
              ...blocker,
              buildSha: 'a'.repeat(40),
              configRevision: 'd26-fixture-v1',
              reasonCode: 'OWNER_PREREQUISITE',
              runId: 'j9-inventory-test',
              status: 'BLOCKED',
            });
          }),
        );
        const baseline = acceptanceScenariosJ.filter(({ entry }) => entry.scenarioId === modePolicyScenario);
        expect(baseline).toHaveLength(3);
        expect(baseline.every(({ blocker }) => blocker === undefined)).toBe(true);
      }),
  );

  it('uses only fixed synthetic cohort fixtures with independent calibration and held-out judgments', () => {
    expect(acceptanceInventoryJRevision).toBe('d26-j-v9');
    const cohorts = new Map(evaluationCohorts.map((cohort) => [cohort.fixtureId, cohort]));
    expect(cohorts.size).toBe(consumers.length * Object.keys(approvedProfiles).length);
    expect(cohorts.size).toBe(evaluationCohorts.length);
    for (const consumer of consumers) {
      for (const [operation, operationProfile] of Object.entries(approvedProfiles)) {
        const fixtureId = `synthetic-j9-${consumer}-${operation}`;
        const sourceFixtureId = ['pdf-compare-text', 'pdf-compare-visual', 'pdf-compare-combined'].includes(operation)
          ? `synthetic-j9-${consumer}-pdf-comparison`
          : fixtureId;
        const cohort = cohorts.get(fixtureId);
        expect(cohort).toMatchObject({
          calibration: {
            datasetId: `${sourceFixtureId}-calibration`,
            judgmentsId: `${sourceFixtureId}-calibration-judgments`,
            seed: 1822,
          },
          consumer,
          fixtureRevision: 'd26-j-v1',
          heldOut: {
            datasetId: `${sourceFixtureId}-held-out`,
            judgmentsId: `${sourceFixtureId}-held-out-judgments`,
            seed: 1823,
          },
          operation,
          operationProfile,
          sourceFixtureId,
        });
        const scope = {
          legalEntity: `${sourceFixtureId}-le`,
          locale: operation === 'lexical-en' ? 'en-US' : 'cs-CZ',
          subjectClass: consumer === 'commerce' ? 'guest' : 'authorized-fixture-reader',
          tenant: `${sourceFixtureId}-tenant`,
        };
        expect(cohort?.scopedFixtureRefs).toEqual(
          consumer === 'commerce' ? { ...scope, storefront: `${sourceFixtureId}-storefront` } : scope,
        );
      }
    }
    for (const { entry, proof } of acceptanceScenariosJ) {
      const cohort = cohorts.get(entry.fixtureId);
      expect(cohort).toMatchObject({
        consumer: entry.consumer,
        fixtureRevision: entry.fixtureRevision,
        operationProfile: entry.routeOrOperation,
      });
      if (entry.consumer === 'core' && proof.files.length > 0) {
        const planning = ['J1-01', 'J1-03', 'J1-04', 'J1-05', 'J1-07'].includes(entry.scenarioId);
        const tenant = { subjectClass: 'authorized-fixture-reader', tenant: cohort?.scopedFixtureRefs.tenant };
        if (planning) {
          expect(entry.scopedFixtureRefs).toEqual({ ...tenant, legalEntity: cohort?.scopedFixtureRefs.legalEntity });
        } else if ([modePolicyScenario, 'J3-02', 'J3-05', 'J6-04'].includes(entry.scenarioId)) {
          expect(entry.scopedFixtureRefs).toEqual({ ...tenant, locale: 'cs-CZ' });
        } else {
          expect(entry.scopedFixtureRefs).toEqual(tenant);
        }
      } else {
        expect(entry.scopedFixtureRefs).toEqual(cohort?.scopedFixtureRefs);
      }
    }
  });

  it('does not turn matching-price or automatic extraction fixtures into native owner evidence', () => {
    for (const { blocker, entry } of acceptanceScenariosJ) {
      if (entry.scenarioId === 'J3-03' && entry.consumer === 'core') {
        expect(entry.expectedRef).toContain('known fixture prices');
      }
      if (entry.scenarioId !== 'J4-02') {
        continue;
      }
      if (entry.consumer === 'core') {
        expect(entry.expectedRef).toContain('fixture owner authority');
        expect(entry.boundary).toBe('UNIT_REFERENCE');
        expect(blocker).toBeUndefined();
      } else {
        expect(entry.boundary).toBe('NATIVE_COMPOSITION');
        expect(blocker?.dependencyIssue).toBe(1818);
        expect(blocker?.unblocksWhen).toContain('native owner connector');
      }
    }
  });

  it('compares J6-06 modalities for each consumer on identical inputs and judgments', () => {
    for (const consumer of consumers) {
      const rows = acceptanceInventoryJ.filter((entry) => entry.consumer === consumer && entry.scenarioId === 'J6-06');
      const fixtures = new Set(rows.map(({ fixtureId }) => fixtureId));
      expect(rows).toHaveLength(3);
      expect(fixtures.size).toBe(rows.length);
      const cohorts = evaluationCohorts.filter(({ fixtureId }) => fixtures.has(fixtureId));
      expect(cohorts).toHaveLength(rows.length);
      const [reference] = cohorts;
      for (const cohort of cohorts) {
        expect(cohort.calibration).toEqual(reference?.calibration);
        expect(cohort.heldOut).toEqual(reference?.heldOut);
      }
    }
  });

  it('preserves translated H5 assertions, locale, closed outcomes and native prerequisites', () => {
    const scenarios = acceptanceScenariosJ.filter(({ entry }) => ids('H5-R', 9).includes(entry.scenarioId));
    for (const { blocker, entry } of scenarios) {
      const sources = commerceAcceptanceScenariosH.filter(
        ({ entry: h }) =>
          h.scenarioId === entry.scenarioId &&
          h.boundary === (entry.consumer === 'commerce' ? 'NATIVE_COMPOSITION' : 'UNIT_REFERENCE'),
      );
      const source = sources.find(({ entry: h }) => entry.variant === `j-${h.variant}`);
      expect(source).toBeDefined();
      expect(entry.expectedRef).toBe(source?.entry.expectedRef);
      expect(entry.outcomeCodes).toEqual(source?.entry.outcomeCodes);
      expect(entry.scopedFixtureRefs.locale).toBe(source?.entry.scopedFixtureRefs.locale);
      expect(blocker).toEqual(source?.blocker);
    }
    const nativeMetric = commerceAcceptanceScenariosH.find(
      ({ entry }) => entry.scenarioId === 'H5-R07' && entry.boundary === 'NATIVE_COMPOSITION',
    )?.blocker;
    expect(nativeMetric).toMatchObject({
      dependencyIssue: 1696,
      dependencyOwner: 'Pricing / Availability',
    });
    expect(nativeMetric?.unblocksWhen).toContain('D24');
    for (const scenarioId of ['J3-03', 'H5-R07']) {
      expect(
        acceptanceScenariosJ.find(({ entry }) => entry.scenarioId === scenarioId && entry.consumer === 'commerce')
          ?.blocker,
      ).toEqual(nativeMetric);
      expect(
        acceptanceScenariosJ.find(({ entry }) => entry.scenarioId === scenarioId && entry.consumer === 'core')?.blocker,
      ).toBeUndefined();
    }
    const variants = scenarios.filter(({ entry }) => entry.scenarioId === 'H5-R08' && entry.consumer === 'commerce');
    expect(variants).toHaveLength(2);
    const defaults = variants.find(({ entry }) => entry.variant === 'j-d24-default-groups');
    expect(defaults?.blocker).toBeUndefined();
    expect(defaults?.entry.expectedRef).toContain('default group limits');
    const products = variants.find(({ entry }) => entry.variant === 'j-d24-products-only');
    expect(products?.blocker).toBeUndefined();
    expect(products?.entry.expectedRef).toContain('configured Product limits');
  });

  it.effect('admits only matching locale, fixture and typed outcomes in executed evidence', () =>
    Effect.forEach(consumers, verifyConsumerEvidence, { discard: true }),
  );

  it.each([
    ['J1-02', [planningFile, retrievalFile]],
    ['J1-03', [planningFile]],
    ['J1-07', [planningFile]],
    ['J2-07', [coverageFile]],
    [modePolicyScenario, [retrievalFile]],
    ['J3-02', [retrievalFile]],
    ['J3-03', ['search-structured-evaluate.test.ts']],
    ['J3-05', [retrievalFile]],
    ['J4-02', [processingFile]],
    ['J5-03', [processingFile]],
    ['J5-05', ['search-representations.test.ts']],
    ['J6-04', [retrievalFile]],
    ['J7-04', [coverageFile]],
    ['J7-07', [coverageFile]],
    ['J8-02', [relationsFile]],
    ['J8-06', [relationsFile]],
    ['J8-07', [relationsFile]],
    ['J8-08', [relationsFile]],
    ['J9-04', [coverageFile]],
  ] as const)('binds %s unit proof only to Core', (scenarioId, files) => {
    const scenarios = acceptanceScenariosJ.filter(({ entry }) => entry.scenarioId === scenarioId);
    expect(scenarios.map(({ entry }) => entry.consumer).toSorted()).toEqual(consumers);
    for (const { entry, proof } of scenarios) {
      expect(proof).toEqual(entry.consumer === 'core' ? { files, suiteId: 'core-search-unit' } : { files: [] });
    }
  });

  it.each([
    ['J4-04', 'core-media-acceptance-pg.test.ts', 'in-memory object storage'],
    ['J5-06', 'search-representation-lifecycle.test.ts', 'fixture owner decisions'],
  ] as const)('limits %s PostgreSQL evidence to the Core fixture', (scenarioId, file, scope) => {
    const rows = acceptanceScenariosJ.filter(({ entry }) => entry.scenarioId === scenarioId);
    expect(rows.map(({ entry }) => entry.consumer).toSorted()).toEqual(consumers);
    for (const { blocker, entry, proof } of rows) {
      if (entry.consumer === 'core') {
        expect(entry.boundary).toBe('POSTGRESQL');
        expect(entry.expectedRef).toContain(scope);
        expect(proof).toEqual({ files: [file], suiteId: coreIntegration });
        expect(blocker).toBeUndefined();
      } else {
        expect(entry.boundary).toBe('NATIVE_COMPOSITION');
        expect(proof).toEqual({ files: [] });
        if (scenarioId === 'J5-06') {
          expect(blocker?.dependencyIssue).toBe(1818);
          expect(blocker?.unblocksWhen).toContain('current authorized owner inventory');
        }
      }
    }
  });

  it('distinguishes the Core predicate control from native Current settlement', () => {
    const rows = acceptanceScenariosJ.filter(({ entry }) => entry.scenarioId === 'J6-04');
    for (const { blocker, entry } of rows) {
      if (entry.consumer === 'core') {
        expect(blocker).toBeUndefined();
        expect(entry.expectedRef).toContain('fixture owner');
      } else {
        expect(entry.boundary).toBe('NATIVE_COMPOSITION');
        expect(blocker).toMatchObject({ dependencyIssue: 1820, dependencyOwner: 'Current settlement owner' });
        expect(blocker?.unblocksWhen).toContain('same invoice');
      }
    }
  });

  it.effect('requires measured recovery only for the Core PostgreSQL recovery pass', () =>
    Effect.gen(function* verifyMeasuredRecovery() {
      const entry = yield* scenarioFor('core', recoveryScenario);
      const other = yield* scenarioFor('core', 'H5-R04');
      const recovery = { firstReadNanos: 5, recoveryNanos: 15, repeatedReadNanos: 8 };
      expect((yield* observe(entry).pipe(Effect.flip)).reason).toBe('UNSAFE_OBSERVATION');
      expect((yield* observe(entry, entry, { recovery })).passed).toBe(1);
      expect((yield* observe(other, other, { recovery }).pipe(Effect.flip)).reason).toBe('UNSAFE_OBSERVATION');
      for (const invalid of [
        { firstReadNanos: 5, recoveryNanos: 5 },
        { ...recovery, recoveryNanos: 4 },
        { ...recovery, recoveryNanos: 5 },
        { ...recovery, firstReadNanos: 0 },
        { ...recovery, repeatedReadNanos: 0 },
        { firstReadNanos: 0, recoveryNanos: 0, repeatedReadNanos: 0 },
        { ...recovery, firstReadNanos: -1 },
        { ...recovery, repeatedReadNanos: 0.5 },
        { ...recovery, recoveryNanos: Number.MAX_SAFE_INTEGER + 1 },
        { ...recovery, repeatedReadNanos: '8' },
        { ...recovery, trace: 'extra' },
      ]) {
        yield* decodePass(entry, { recovery: invalid }).pipe(Effect.flip);
      }
    }),
  );

  it('binds only Core recovery measurements and withdrawal checks to PostgreSQL', () => {
    const rows = acceptanceScenariosJ.filter(({ entry }) => entry.scenarioId === recoveryScenario);
    expect(rows.map(({ entry }) => entry.consumer).toSorted()).toEqual(consumers);
    for (const { entry, proof } of rows) {
      if (entry.consumer === 'core') {
        expect(entry.boundary).toBe('POSTGRESQL');
        expect(proof).toEqual({
          files: ['search-catch-up.test.ts', 'search-representation-lifecycle.test.ts'],
          suiteId: coreIntegration,
        });
        expect(entry.expectedRef).toBe(
          'Measure time from invalidation to the first verified read. Record latency for first and repeated reads. Verify recovery never restores forbidden sources.',
        );
      } else {
        expect(entry.boundary).toBe('NATIVE_COMPOSITION');
        expect(proof).toEqual({ files: [] });
      }
    }
  });

  it.effect('accepts only the ordered, fixture-approved Core SQL owner set and exact aggregates', () =>
    Effect.gen(function* verifyOwnerSet() {
      const entry = yield* scenarioFor('core', ownerSetScenario);
      const other = yield* scenarioFor('core', 'H5-R04');
      const fixtureRecordRefs = ['item-x', 'item-b', 'item-c', 'item-d', 'item-z'];
      const approved = ['item-b', 'item-c', 'item-d', 'item-x', 'item-z'];
      const ownerSet = { blue: 4, red: 3 };
      const fields = { facetCount: 2, fixtureRecordRefs, ownerSet, pageCount: 3, total: 5 };
      expect((yield* observe(entry, entry, fields, approved)).passed).toBe(1);
      expect((yield* observe(entry, entry, fields, approved.slice(1)).pipe(Effect.flip)).reason).toBe(
        'UNSAFE_OBSERVATION',
      );
      expect((yield* observe(other, other, { ownerSet }).pipe(Effect.flip)).reason).toBe('UNSAFE_OBSERVATION');
      const { fixtureRecordRefs: _refs, ...withoutRefs } = fields;
      const { ownerSet: _buckets, ...withoutBuckets } = fields;
      const { total: _total, ...withoutTotal } = fields;
      const { pageCount: _pages, ...withoutPages } = fields;
      const { facetCount: _facets, ...withoutFacets } = fields;
      for (const invalid of [
        withoutRefs,
        withoutBuckets,
        withoutTotal,
        withoutPages,
        withoutFacets,
        { ...fields, fixtureRecordRefs: fixtureRecordRefs.slice(1) },
        { ...fields, fixtureRecordRefs: approved },
        { ...fields, fixtureRecordRefs: ['item-other', ...fixtureRecordRefs.slice(1)] },
        { ...fields, fixtureRecordRefs: ['item-b', ...fixtureRecordRefs.slice(1)] },
        { ...fields, total: 4 },
        { ...fields, pageCount: 2 },
        { ...fields, facetCount: 3 },
        { ...fields, ownerSet: { blue: 3, red: 4 } },
        { ...fields, ownerSet: { blue: 4, red: 2 } },
        { ...fields, sampleCount: 5 },
      ]) {
        expect((yield* observe(entry, entry, invalid, [...approved, 'item-other']).pipe(Effect.flip)).reason).toBe(
          'UNSAFE_OBSERVATION',
        );
      }
      for (const invalid of [{ blue: 4 }, { ...ownerSet, green: 1 }, { ...ownerSet, red: -1 }]) {
        yield* decodePass(entry, { ...fields, ownerSet: invalid }).pipe(Effect.flip);
      }
    }),
  );

  it('binds owner-set SQL proof only to Core and keeps native owner reads blocked', () => {
    const rows = acceptanceScenariosJ.filter(({ entry }) => entry.scenarioId === ownerSetScenario);
    expect(rows.map(({ entry }) => entry.consumer).toSorted()).toEqual(consumers);
    for (const { blocker, entry, proof } of rows) {
      if (entry.consumer === 'core') {
        expect(entry.boundary).toBe('POSTGRESQL');
        expect(proof).toEqual({ files: ['search-generations.test.ts'], suiteId: coreIntegration });
        expect(blocker).toBeUndefined();
      } else {
        expect(proof).toEqual({ files: [] });
        expect(entry.boundary).toBe('NATIVE_COMPOSITION');
        expect(blocker).toMatchObject({ dependencyIssue: 1820, dependencyOwner: 'Complete-read domain owner' });
        expect(blocker).toEqual(
          acceptanceScenariosJ.find(
            ({ entry: other }) => other.consumer === entry.consumer && other.scenarioId === 'J9-07',
          )?.blocker,
        );
      }
    }
  });

  it('distinguishes searchable formats, already-verified PDF evidence and partial readiness', () => {
    for (const consumer of consumers) {
      const scenarios = acceptanceScenariosJ.filter(({ entry }) => entry.consumer === consumer);
      const formats = scenarios.filter(({ entry }) => entry.scenarioId === 'J5-FORMAT');
      expect(formats.map(({ entry }) => entry.routeOrOperation).toSorted()).toEqual(
        Object.values(referenceFormats).toSorted(),
      );
      expect(new Set(formats.map(({ entry }) => entry.fixtureId)).size).toBe(formats.length);
      for (const [format, profile] of Object.entries(referenceFormats)) {
        const row = formats.find(({ entry }) => entry.routeOrOperation === profile);
        expect(row?.entry.fixtureId).toBe(`synthetic-j9-${consumer}-${format}`);
        if (formatLoci.has(format)) {
          verifyDeterministicFormat(consumer, format, row);
        } else if (['jpeg', 'png', 'webp', 'pdf-scan'].includes(format)) {
          expect(row?.blocker?.dependencyOwner).toMatch(/approved provider/u);
        } else {
          expect(row?.blocker?.dependencyOwner).toMatch(/parser/u);
          expect(row?.blocker?.unblocksWhen).toContain('searchable representation');
        }
      }
      verifyDocumentCases(consumer, scenarios);
    }
  });
});
