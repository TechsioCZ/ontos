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
import { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

export const discoveryScenarioKey = 'commerce/#1704/H1-03/d24/NATIVE_COMPOSITION';
const owners = new Map([
  ['assortment', 'commerce.assortment'],
  ['catalog', 'commerce.catalog'],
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

interface DiscoveryEvidenceInput
  extends
    Omit<SearchEvidenceBasis, 'configRevision'>,
    Record<(typeof questions)[number], { readonly body: string; readonly status: number }> {
  readonly artifactRef: string;
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly composition: ApplicationComposition;
}

/** Pin the host's verified checkout, serving lane and published contracts independently of both responses. */
const discoveryManifest = Effect.fnUntraced(function* discoveryManifest(input: DiscoveryEvidenceInput) {
  const [scenario, duplicate] = commerceAcceptanceScenariosH.filter(
    ({ entry }) => searchEvidenceRowKey(entry) === discoveryScenarioKey,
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
    entry.scopedFixtureRefs.subjectClass !== 'guest' ||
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
  const fixture = yield* decodeSearchEvidenceFixtureManifest({
    fixtureId: entry.fixtureId,
    fixtureRevision: entry.fixtureRevision,
    recordRefs: [...facts.exactSku.visibleProducts, facts.exactSku.exactTarget.variantId].map(
      (label) => `fixture:${oracle.id}:${oracle.revision}:${label}`,
    ),
  });
  const pins = { artifactRefs: [artifactRef], disabledFeatures: [], ownerContractVersions };
  const manifest = {
    basis: { buildSha, configRevision: composition.revision, projectionRevision, runId },
    fixtures: [fixture],
    inventoryRevision: searchAcceptanceInventoryRevision,
    scenarios: { [discoveryScenarioKey]: pins },
  };
  return { entry, fixture, manifest, pins };
});

type DiscoveryJourney = Omit<DiscoveryEvidenceInput, 'artifactRef' | 'buildSha' | 'runId'>;

const verifyAnswers = Effect.fnUntraced(function* verifyAnswers(input: DiscoveryJourney) {
  if (!validCatalog(input.catalog) || new Set(Object.values(input.catalog)).size !== 4) {
    return yield* rejected();
  }
  for (const question of questions) {
    const answer = input[question];
    if (!validAnswer(answer)) {
      return yield* rejected();
    }
    yield* verifyDiscoveryListing(input.catalog, question, answer.body);
  }
  return yield* Effect.void;
});

/** Nothing from a D24 payload, including the actual Catalog IDs, leaves this assertion boundary. */
export const produceDiscoveryEvidence = Effect.fn('Discovery.produceEvidence')(function* produceEvidence(
  input: DiscoveryEvidenceInput,
) {
  const { entry, fixture, manifest, pins } = yield* discoveryManifest(input);
  yield* verifyAnswers(input);
  const { outcomeCodes: _outcomeCodes, reasonCodes: _reasonCodes, ...identity } = entry;
  const row = yield* decodeSearchEvidenceRow({
    ...identity,
    ...manifest.basis,
    artifactRef: input.artifactRef,
    caseCount: questions.length,
    observedSafeFields: {
      fixtureRecordRefs: fixture.recordRefs,
      httpStatus: input.exactSku.status,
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
  if (verdict.status !== 'PASS') {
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

/** Every native run checks both questions. Only a pinned CI run can publish an acceptance artifact. */
export const verifyDiscoveryJourney = Effect.fn('Discovery.verifyJourney')(function* verifyJourney(
  journey: DiscoveryJourney,
) {
  const directory = yield* Config.option(Config.schema(Schema.NonEmptyString, 'D26_DISCOVERY_EVIDENCE_DIR'));
  if (Option.isNone(directory)) {
    return yield* verifyAnswers(journey);
  }
  const buildSha = yield* Config.String('GITHUB_SHA');
  const run = yield* Config.schema(ciNumber, 'GITHUB_RUN_ID');
  const attempt = yield* Config.schema(ciNumber, 'GITHUB_RUN_ATTEMPT');
  const artifactRef = 'h1-03.jsonl';
  const { manifest, row } = yield* produceDiscoveryEvidence({
    ...journey,
    artifactRef,
    buildSha,
    runId: `${run}:${attempt}`,
  });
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
  yield* fs.writeFileString(path.join(directory.value, 'manifest.json'), `${yield* encode(manifest)}\n`, {
    flag: 'wx',
  });
  return yield* fs.writeFileString(path.join(directory.value, artifactRef), `${yield* encode(row)}\n`, { flag: 'wx' });
});
