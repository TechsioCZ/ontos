import { buildApplicationCompositionCatalog } from '@app/core-runtime';
import type { ApplicationComposition } from '@app/core-runtime';
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect';

import { searchAcceptanceInventoryRevision } from '../../search-acceptance.mts';
import { commerceAcceptanceScenariosH } from '../../search-evidence/inventory-h.mts';
import { rollUpEvidence } from '../../search-evidence/rollup.mts';
import type { SearchEvidenceBasis } from '../../search-evidence/rollup.mts';
import {
  decodeSearchEvidenceFixtureManifest,
  decodeSearchEvidenceInventoryEntry,
  decodeSearchEvidenceRow,
  SearchEvidenceDecodeError,
  searchEvidenceRowKey,
} from '../../search-evidence/schema.mts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { isDiscoveryGtinProof } from './commerce-search-discovery-gtin-evidence.mts';
import type { DiscoveryGtinProof } from './commerce-search-discovery-gtin-evidence.mts';
import { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';
import { isDiscoveryRetailProof } from './commerce-search-discovery-retail.mts';
import type { DiscoveryRetailProof } from './commerce-search-discovery-retail.mts';

export const discoveryScenarioKey = 'commerce/#1704/H1-03/d24/NATIVE_COMPOSITION';
export const retailScenarioKey = 'commerce/#1704/H1-02/d24-retail/NATIVE_COMPOSITION';
export const gtinScenarioKey = 'commerce/#1704/H1-04/d24/NATIVE_COMPOSITION';
const scenarios = {
  guest: { key: discoveryScenarioKey, subject: 'guest' },
  packaging: { key: gtinScenarioKey, subject: 'guest' },
  retail: { key: retailScenarioKey, subject: 'retail' },
} as const;
const owners = new Map([
  ['assortment', 'commerce.assortment'],
  ['catalog', 'commerce.catalog'],
  ['commerce-cart', 'commerce.cart'],
  ['commerce-customer-context', 'commerce.customer-context'],
  ['commerce-market-catalog', 'commerce.market-catalog'],
  ['commerce-search', 'commerce.search'],
  ['commerce-storefront-api', 'commerce.storefront-api'],
  ['storefront-registry', 'commerce.storefront-registry'],
]);
const oracle = { id: 'guest-czech-mug', revision: 1 } as const;
const facts = discoveryExpectedFacts[oracle.id][oracle.revision];
const questions = ['exactSku', 'title'] as const;
const validAnswer = Schema.is(Schema.Struct({ body: Schema.String, status: Schema.Literal(200) }));
const uuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const validCatalog = Schema.is(
  Schema.Struct({ hidden: uuid, hiddenVariant: uuid, permitted: uuid, permittedVariant: uuid }),
);
const validLane = Schema.is(uuid);
const artifactPath = Schema.is(Schema.String.check(Schema.isPattern(/^[a-zA-Z\d][\w.-]*(?:\/[a-zA-Z\d][\w.-]*)*$/u)));
// The serving lane ID and its seal, Core active and Core invalidation revisions. A delivery ID is not a projection.
export const servingRevision = Schema.is(
  Schema.String.check(
    Schema.makeFilter((value) => {
      const [lane, ...revisions] = value.split(':');
      return (
        validLane(lane) && revisions.length === 3 && revisions.every((revision) => /^(?:0|[1-9]\d*)$/u.test(revision))
      );
    }),
  ),
);
const rejected = () => new SearchEvidenceDecodeError({});

interface DiscoveryBasis extends Omit<SearchEvidenceBasis, 'configRevision'> {
  readonly artifactRef: string;
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly composition: ApplicationComposition;
}

type GuestAnswers = Record<(typeof questions)[number], { readonly body: string; readonly status: number }>;
type DiscoveryJourney = Omit<DiscoveryBasis, 'artifactRef' | 'buildSha' | 'runId'> &
  GuestAnswers & {
    readonly gtinProof: DiscoveryGtinProof;
    readonly retailProof: DiscoveryRetailProof;
  };
type DiscoveryAnswers = Pick<DiscoveryBasis, 'catalog' | 'projectionRevision'> &
  (
    | ({ readonly scenario: 'guest' } & GuestAnswers)
    | { readonly gtinProof: DiscoveryGtinProof; readonly scenario: 'packaging' }
    | { readonly retailProof: DiscoveryRetailProof; readonly scenario: 'retail' }
  );
type DiscoveryEvidenceInput = DiscoveryBasis & DiscoveryAnswers;

/** Each independently selectable scenario pins the same checkout, serving lane and published contracts. */
const discoveryManifest = Effect.fnUntraced(function* discoveryManifest(input: DiscoveryEvidenceInput) {
  const { key: scenarioKey, subject } = scenarios[input.scenario];
  const [scenario, duplicate] = commerceAcceptanceScenariosH.filter(
    ({ entry }) => searchEvidenceRowKey(entry) === scenarioKey,
  );
  if (scenario === undefined || duplicate !== undefined || scenario.blocker !== undefined) {
    return yield* rejected();
  }
  const entry = yield* decodeSearchEvidenceInventoryEntry(scenario.entry);
  const { artifactRef, buildSha, composition, projectionRevision, runId } = input;
  if (!artifactPath(artifactRef) || !servingRevision(projectionRevision)) {
    return yield* rejected();
  }
  yield* buildApplicationCompositionCatalog(composition).pipe(Effect.mapError(rejected));
  if (
    entry.fixtureId !== 'd24-owner-journey' ||
    entry.scopedFixtureRefs.locale !== facts.intent.languageTag ||
    entry.scopedFixtureRefs.subjectClass !== subject ||
    composition.modules.length !== owners.size ||
    composition.modules.some(({ deployment, moduleId }) => owners.get(deployment.appId) !== moduleId)
  ) {
    return yield* rejected();
  }
  // The public version alone is the DTO schema version, not the identity of this owner's contract.
  const ownerContractVersions = Object.fromEntries(
    composition.modules.map(({ moduleId, publicContract }) => [
      moduleId,
      `${publicContract.version}:${publicContract.sha256}`,
    ]),
  );
  const records = [...facts.exactSku.visibleProducts, facts.exactSku.exactTarget.variantId];
  const labels = input.scenario === 'packaging' ? [...records, 'permittedPackage'] : records;
  const fixture = yield* decodeSearchEvidenceFixtureManifest({
    fixtureId: entry.fixtureId,
    fixtureRevision: entry.fixtureRevision,
    recordRefs: labels.map((label) => `fixture:${oracle.id}:${oracle.revision}:${label}`),
  });
  const pins = { artifactRefs: [artifactRef], disabledFeatures: [], ownerContractVersions };
  const manifest = {
    basis: { buildSha, configRevision: composition.revision, projectionRevision, runId },
    fixtures: [fixture],
    inventoryRevision: searchAcceptanceInventoryRevision,
    scenarios: { [scenarioKey]: pins },
  };
  return { entry, fixture, manifest, pins };
});

const verifyAnswers = Effect.fnUntraced(function* verifyAnswers(input: DiscoveryAnswers) {
  if (!validCatalog(input.catalog) || new Set(Object.values(input.catalog)).size !== 4) {
    return yield* rejected();
  }
  if (input.scenario === 'packaging') {
    if (!isDiscoveryGtinProof(input.gtinProof, input.catalog, input.projectionRevision)) {
      return yield* rejected();
    }
    return { caseCount: 1, observations: { httpStatus: 200 } };
  }
  if (input.scenario === 'retail') {
    if (!isDiscoveryRetailProof(input.retailProof, input.catalog)) {
      return yield* rejected();
    }
    // Both questions with no session, signed in, after revocation, and as unaffected Guest.
    return { caseCount: questions.length * 4, observations: {} };
  }
  for (const question of questions) {
    const answer = input[question];
    if (!validAnswer(answer)) {
      return yield* rejected();
    }
    yield* verifyDiscoveryListing(input.catalog, question, answer.body);
  }
  return { caseCount: questions.length, observations: { httpStatus: input.exactSku.status } };
});

/** Nothing from a D24 payload, including the actual Catalog IDs, leaves this assertion boundary. */
export const produceDiscoveryEvidence = Effect.fn('Discovery.produceEvidence')(function* produceEvidence(
  input: DiscoveryEvidenceInput,
) {
  const { entry, fixture, manifest, pins } = yield* discoveryManifest(input);
  const { caseCount, observations } = yield* verifyAnswers(input);
  const { outcomeCodes: _outcomeCodes, reasonCodes: _reasonCodes, ...identity } = entry;
  const row = yield* decodeSearchEvidenceRow({
    ...identity,
    ...manifest.basis,
    artifactRef: input.artifactRef,
    caseCount,
    observedSafeFields: {
      fixtureRecordRefs: fixture.recordRefs,
      ...observations,
      total: facts.exactSku.visibleProducts.length,
    },
    ownerContractVersions: pins.ownerContractVersions,
    status: 'PASS',
  });
  const verdict = yield* rollUpEvidence({
    basis: manifest.basis,
    fixtures: manifest.fixtures,
    rows: [row],
    scenarios: [{ ...pins, entry }],
  });
  if (row.status !== 'PASS' || verdict.status !== 'PASS') {
    return yield* rejected();
  }
  return { manifest, row };
});

const decodeBuild = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ deliveryUnit: Schema.Struct({ buildMarker: Schema.String, sourceRevision: Schema.String }) }),
  ),
);
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const ciNumber = Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u));

/** Every native run checks all three journeys. Only a pinned CI run can publish an acceptance artifact. */
export const verifyDiscoveryJourney = Effect.fn('Discovery.verifyJourney')(function* verifyJourney(
  journey: DiscoveryJourney,
) {
  const directory = yield* Config.option(Config.schema(Schema.NonEmptyString, 'D26_DISCOVERY_EVIDENCE_DIR'));
  if (Option.isNone(directory)) {
    yield* verifyAnswers({ ...journey, scenario: 'guest' });
    yield* verifyAnswers({ ...journey, scenario: 'retail' });
    yield* verifyAnswers({ ...journey, scenario: 'packaging' });
    return yield* Effect.void;
  }
  const buildSha = yield* Config.String('GITHUB_SHA');
  const run = yield* Config.schema(ciNumber, 'GITHUB_RUN_ID');
  const attempt = yield* Config.schema(ciNumber, 'GITHUB_RUN_ATTEMPT');
  const basis = { ...journey, buildSha, runId: `${run}:${attempt}` };
  const guest = yield* produceDiscoveryEvidence({ ...basis, artifactRef: 'h1-03.jsonl', scenario: 'guest' });
  const retail = yield* produceDiscoveryEvidence({ ...basis, artifactRef: 'h1-02-retail.jsonl', scenario: 'retail' });
  const packaging = yield* produceDiscoveryEvidence({ ...basis, artifactRef: 'h1-04.jsonl', scenario: 'packaging' });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL('../../..', import.meta.url));
  const { modules, shell } = journey.composition;
  for (const { deployment } of [shell, ...modules]) {
    const group = deployment.appId === 'shell-super-app' ? 'apps' : 'verticals';
    const file = path.join(root, group, deployment.appId, '.output', 'ultramodern-build.json');
    const { deliveryUnit } = yield* fs
      .readFileString(file)
      .pipe(Effect.flatMap(decodeBuild), Effect.mapError(rejected));
    if (deliveryUnit.sourceRevision !== buildSha || deliveryUnit.buildMarker !== deployment.buildMarker) {
      return yield* Effect.fail(new Error(`Discovery fixture: stale build for ${deployment.appId}`));
    }
  }
  yield* fs.makeDirectory(directory.value);
  for (const [file, { manifest, row }] of [
    ['manifest.json', guest],
    ['retail-manifest.json', retail],
    ['gtin-manifest.json', packaging],
  ] as const) {
    yield* fs.writeFileString(path.join(directory.value, file), `${yield* encode(manifest)}\n`, { flag: 'wx' });
    yield* fs.writeFileString(path.join(directory.value, row.artifactRef), `${yield* encode(row)}\n`, { flag: 'wx' });
  }
  return yield* Effect.void;
});
