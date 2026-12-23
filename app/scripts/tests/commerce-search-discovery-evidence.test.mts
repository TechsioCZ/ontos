import { randomUUID } from 'node:crypto';

import { ONTOS_SHELL_CONTRIBUTION_ABI } from '@app/core-runtime';
import {
  compositionFixtureContentDigest,
  makeModuleContractFixture,
  makePublishedApplicationCompositionSnapshotFixture,
} from '@app/core-runtime/testing/module-contract';
import { ConfigProvider, Effect, FileSystem, Path, Redacted, Ref } from 'effect';
import { HttpClient } from 'effect/http';
import { ChildProcessSpawner } from 'effect/process';
import { TestConsole } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  attributedGtinScenarioKey,
  compatibilityScenarioKey,
  facetsScenarioKey,
  facetRelevanceScenarioKey,
  blankScenarioKey,
  emptyScenarioKey,
  invalidScenarioKey,
  historicalSkuScenarioKey,
  dualMatchScenarioKey,
  normalizedSkuScenarioKey,
  orderScenarioKey,
  partialOmissionScenarioKey,
  allOmittedScenarioKey,
  unavailableScenarioKey,
  subtreeScenarioKey,
  revokedScenarioKey,
  cursorScenarioKey,
  czechLexicalScenarioKey,
  englishLexicalScenarioKey,
  czechSlotsScenarioKey,
  englishSlotsScenarioKey,
  defaultGroupsScenarioKey,
  configuredMembershipScenarioKey,
  defaultMembershipScenarioKey,
  policyIsolationScenarioKey,
  privateFactsScenarioKey,
  staffRefusalScenarioKey,
  readAuditScenarioKey,
  diagnosticsScenarioKey,
  detailScenarioKey,
  fieldsetScenarioKey,
  foreignContextScenarioKey,
  discoveryScenarioKey,
  groupsScenarioKey,
  gtinScenarioKey,
  guestScenarioKey,
  tenantAScenarioKey,
  tenantBScenarioKey,
  guestAScenarioKey,
  guestBScenarioKey,
  hiddenScenarioKey,
  localeChangedScenarioKey,
  inventoryScenarioKey,
  interruptionScenarioKey,
  lossScenarioKey,
  maximumScenarioKey,
  rebuildScenarioKey,
  recoveryAScenarioKey,
  recoveryBScenarioKey,
  restrictionScenarioKey,
  produceDiscoveryEvidence,
  previewScenarioKey,
  productsOnlyScenarioKey,
  publicationScenarioKey,
  rankingScenarioKey,
  relevanceScenarioKey,
  safeRelevanceScenarioKey,
  retailScenarioKey,
  retryScenarioKey,
  verifyDiscoveryJourney,
} from '../integration/support/commerce-search-discovery-evidence.mts';
import {
  discoveryExpectedFacts,
  discoveryInventory,
} from '../integration/support/commerce-search-discovery-expected.mts';
import { runSearchAcceptance } from '../search-acceptance.mts';
import { runFieldset } from './commerce-search-discovery-fieldset.spec.mts';
import { axis, runCompatibility } from './support/commerce-search-discovery-compatibility.spec.mts';
import { verifyDiscoveryMaximum } from '../integration/support/commerce-search-discovery-maximum.mts';
import { discoveryOwnerActionLayer } from '../integration/support/commerce-search-discovery-owner-facts.mts';
import { policyBoundsExchangeCount } from '../integration/support/commerce-search-discovery-policy-bounds.mts';
import { maximumProductIds, policyBoundsClient } from './support/commerce-search-discovery-policy-bounds.spec.mts';
import { exerciseRefusal, maximumFetch } from './support/commerce-search-discovery-configuration.spec.mts';
import { isolationObservations } from './support/commerce-search-discovery-isolation.spec.mts';
import { runTenants, tenants } from './support/commerce-search-discovery-tenants.spec.mts';
import { runLexical } from './support/commerce-search-discovery-lexical.spec.mts';
import { runRanking } from './support/commerce-search-discovery-ranking.spec.mts';
import { runInterruption } from './support/commerce-search-discovery-interruption.spec.mts';
import { runInventory } from './support/commerce-search-discovery-inventory.spec.mts';
import { runReadAudit } from './support/commerce-search-discovery-read-audit.spec.mts';
import { runDiagnostics } from './support/commerce-search-discovery-diagnostics.spec.mts';
import { runRestriction } from './support/commerce-search-discovery-restriction.spec.mts';
import { runRebuild } from './support/commerce-search-discovery-rebuild.spec.mts';
import { runLoss } from './support/commerce-search-discovery-loss.spec.mts';
import { hiddenDraft, runHidden } from './support/commerce-search-discovery-hidden.spec.mts';
import { rankingProductIds, groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import {
  browseCategory,
  browseChild,
  dualVariantId,
  gtinVariantId,
  questionObservations,
  rankings,
} from './support/commerce-search-discovery-questions.spec.mts';
import {
  runPublication,
  detail,
  draftRevisionId,
  draftTitle,
  token,
} from './support/commerce-search-discovery-publication.spec.mts';
import { detailJourney } from './support/commerce-search-discovery-detail.spec.mts';
import { searchEvidenceRowKey } from '../search-evidence/schema.mts';
import {
  catalog,
  cookie,
  exactSku,
  journey,
  offlinePassword,
  page,
  retail,
  retailCursor,
  title,
} from './support/commerce-search-discovery-retail.spec.mts';

const guestTitle = 'guest:title';
const axisSku = 'GLAZE-RED-671';
const fieldsetArtifactRef = 'h3-11.jsonl';
const compatibilityArtifactRef = 'h3-08.jsonl';
const cursorArtifactRef = 'h2-10.jsonl';
const operationsFixture = 'd24-operations';
const operatorCompany = 'synthetic-le-a';
const operatorStorefront = 'synthetic-storefront-a';
const firstTenant = 'synthetic-tenant-a';
const secondTenant = 'synthetic-tenant-b';
const structuredCorrectness = 'structured-correctness';
const truthfulOutcomes = 'truthful-outcomes';
const offlineMachineKey = 'offline-machine-key';
const offlineStorefront = 'offline-storefront';
const commonOwners = {
  assortment: 'commerce.assortment',
  catalog: 'commerce.catalog',
  'commerce-cart': 'commerce.cart',
  'commerce-customer-context': 'commerce.customer-context',
  'commerce-market-catalog': 'commerce.market-catalog',
  'commerce-search': 'commerce.search',
  'commerce-storefront-api': 'commerce.storefront-api',
  content: 'commerce.content',
  'storefront-registry': 'commerce.storefront-registry',
};
const owners = {
  ...commonOwners,
  availability: 'commerce.availability',
  inventory: 'commerce.inventory',
  'price-group-catalog': 'pricing.price-group-catalog',
  pricing: 'commerce.pricing',
};
const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const buildSha = compositionFixtureContentDigest(randomUUID());
const deployment = { appId: 'shell-super-app', buildMarker: randomUUID() } as const;
const input = Effect.fnUntraced(function* nativeFixture(
  deployments: readonly [string, string][] = Object.entries(owners),
) {
  const { composition } = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: deployments.map(([appId, moduleId]) =>
      makeModuleContractFixture({ appId, buildMarker: randomUUID(), moduleId }),
    ),
    publishedShellRuntime: {
      document: JSON.stringify({
        contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
        coreCapabilities: [],
        deployment,
        schemaVersion: '2',
      }),
      receiverDeployment: deployment,
    },
    validityMs: 60_000,
  });
  const projectionRevision = `${randomUUID()}:3:6:0`;
  return {
    artifactRef: 'artifacts/native/h1-03.jsonl',
    browseCategory,
    browseChild,
    buildSha,
    catalog,
    composition,
    dualVariantId,
    gtinVariantId,
    guestProof: yield* journey().machineGuest(projectionRevision),
    limitProductIds: groupFixture.limitProductIds,
    projectionRevision,
    retailProfileId: retail.profileId,
    runId: randomUUID(),
    scenario: 'sku' as const,
  };
});

// Exercise the real CLI proof reader and selection without writing an artifact or running a suite.
const czechLexicalArtifactRef = 'h5-r03.jsonl';
const setQuery = 'Kameninová sada';
const manifestFile = 'manifest.json';
const admit = (
  manifest: Effect.Success<ReturnType<typeof produceDiscoveryEvidence>>['manifest'],
  row: string,
  scenario = discoveryScenarioKey,
) =>
  runSearchAcceptance({
    benchmark: false,
    commerce: false,
    dryRun: false,
    evidence: 'evidence.jsonl',
    integration: false,
    manifest: manifestFile,
    native: true,
    proof: true,
    scenario,
  }).pipe(
    Effect.provide([Path.layer, TestConsole.layer]),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        readFileString: (name) => Effect.succeed(name === manifestFile ? JSON.stringify(manifest) : row),
      }),
    ),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
      ...ChildProcessSpawner.make(() => Effect.die('Unexpected test process')),
      string: () => Effect.succeed(buildSha),
    }),
  );

const lossAfterInventory = (revision: string) => runLoss(revision, undefined, `${revision.split(':')[0]}:2:4:0`);

const observations = Effect.fnUntraced(function* observations(host: Effect.Success<ReturnType<typeof input>>) {
  const refusal = exerciseRefusal(host.composition.revision, host.projectionRevision);
  const groups = yield* refusal.run;
  const pair = { ...tenants, first: { ...tenants.first, tenantId: refusal.definitionRef.tenantId } };
  const controls = yield* isolationObservations(host.projectionRevision, groups.configurationProof);
  const loss = yield* lossAfterInventory(host.projectionRevision);
  const inventory = yield* runInventory(loss.initialProjectionRevision);
  const lexicalProof = yield* runLexical({ ...host, ...groups, ...controls });
  const tenantsProof = yield* runTenants({ ...host, ...groups, ...controls, tenants: pair });
  const ranking = {
    ...host,
    ...groups,
    ...controls,
    rankingProductIds,
    tenants: pair,
    tenantsProof,
  };
  const rankingProof = yield* runRanking(ranking);
  return {
    ...groups,
    ...controls,
    ...inventory,
    ...(yield* runInterruption(inventory.inventoryStartRevision)),
    ...loss,
    ...(yield* runRestriction({ ...host, ...controls, ...groups, lexicalProof, tenants: pair })),
    axis,
    compatibilityProof: yield* runCompatibility({ ...host, ...groups, axis }),
    diagnosticsProof: yield* runDiagnostics({ ...host, ...controls, tenants: pair }),
    fieldsetProof: yield* runFieldset({ ...host, ...groups, ...controls, tenants: pair }),
    hiddenProof: yield* runHidden({ ...ranking, axis, rankingProof }),
    lexicalProof,
    maximumProductIds,
    publicationProof: yield* runPublication({ ...host, ...groups, ...controls }),
    rankingProductIds,
    rankingProof,
    readAuditProof: yield* runReadAudit({ ...host, tenants: pair }),
    rebuildProof: yield* runRebuild({ ...host, ...loss, tenants: pair }),
    tenants: pair,
    tenantsProof,
  };
});

const maximumObservation = Effect.fnUntraced(function* maximumObservation(
  host: Effect.Success<ReturnType<typeof input>> & Effect.Success<ReturnType<typeof observations>>,
  questionsProof: Effect.Success<ReturnType<typeof questionObservations>>,
  stale?: Effect.Success<ReturnType<typeof questionObservations>>,
) {
  const phases = [policyBoundsClient('default'), policyBoundsClient('maximum'), policyBoundsClient('default')];
  const requests = yield* Ref.make(0);
  const client = HttpClient.make((request) =>
    Ref.getAndUpdate(requests, (n) => n + 1).pipe(
      Effect.flatMap((index) => {
        const phase = phases[Math.floor(index / policyBoundsExchangeCount)];
        return phase === undefined ? Effect.die('Unexpected extra policy exchange') : phase.execute(request);
      }),
    ),
  );
  const configuration = {
    ...host.tenants.first,
    compositionRevision: host.composition.revision,
    groupsProof: host.groupsProof,
    ownerBaseUrl: () => 'https://fixture.invalid/commerce-search-api',
    signBuyer: () => Effect.succeed(Redacted.make('Bearer offline-maximum')),
  };
  return yield* verifyDiscoveryMaximum({
    ...groupFixture,
    ...host,
    configuration,
    questionsProof,
    repeatQuestions: (activation) =>
      stale === undefined ? questionObservations(host.projectionRevision, host, activation) : Effect.succeed(stale),
  }).pipe(
    Effect.provide(discoveryOwnerActionLayer),
    maximumFetch(),
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.map(({ maximumPolicyProof }) => maximumPolicyProof),
  );
});

describe('H1–H6 native D24 scenario evidence', () => {
  it.effect('admits only this inventory row, with the two verified cases and no payload or owner-issued IDs', () =>
    Effect.gen(function* admitted() {
      const host = yield* input();
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row));
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1704/H1-03/d24/NATIVE_COMPOSITION',
      ]);
      expect(row).toMatchObject({
        buildSha,
        caseCount: 2,
        configRevision: host.composition.revision,
        fixtureId: 'd24-owner-journey',
        observedSafeFields: {
          fixtureRecordRefs: ['fixture:guest-czech-mug:1:permitted', 'fixture:guest-czech-mug:1:permittedVariant'],
          httpStatus: 200,
          total: 1,
        },
        ownerContractVersions: Object.fromEntries(
          host.composition.modules.map(({ publicContract }) => [
            publicContract.id,
            `${publicContract.version}:${publicContract.sha256}`,
          ]),
        ),
        projectionRevision: host.projectionRevision,
        runId: host.runId,
      });
      const serialized = JSON.stringify({ manifest, row });
      for (const text of [
        ...Object.values(catalog),
        facts.title.query,
        facts.exactSku.query,
        'contractDocument',
        'trace',
      ]) {
        expect(serialized).not.toContain(text);
      }
    }),
  );

  it.effect(
    'refuses stale build, composition, projection, owner and fixture claims against the original manifest',
    () =>
      Effect.gen(function* stale() {
        const { manifest, row } = yield* produceDiscoveryEvidence(yield* input());
        const staleSha = compositionFixtureContentDigest(randomUUID());
        const staleManifest = { ...manifest, basis: { ...manifest.basis, buildSha: staleSha } };
        yield* Effect.flip(admit(staleManifest, JSON.stringify({ ...row, buildSha: staleSha })));
        for (const patch of [
          { buildSha: staleSha },
          { configRevision: compositionFixtureContentDigest(randomUUID()) },
          { projectionRevision: `${randomUUID()}:2:4:0` },
          { ownerContractVersions: { 'commerce.catalog': '2' } },
          { observedSafeFields: { fixtureRecordRefs: ['unlisted'] } },
        ]) {
          yield* Effect.flip(admit(manifest, JSON.stringify({ ...row, ...patch })));
        }
      }),
  );

  it.effect('requires a new machine token and both verified listings before admitting Guest', () =>
    Effect.gen(function* machineEvidence() {
      const host = yield* input();
      const { events, machineGuest } = journey();
      const guestProof = yield* machineGuest(host.projectionRevision);
      expect(events).toEqual(['oauth', 'unavailable:title', 'oauth', 'guest:exactSku', guestTitle]);
      const guest = { ...host, artifactRef: 'h1-01.jsonl', guestProof, scenario: 'guest' as const };
      const { manifest, row } = yield* produceDiscoveryEvidence(guest);
      const result = yield* admit(manifest, JSON.stringify(row), guestScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1704/H1-01/d24/NATIVE_COMPOSITION',
      ]);
      yield* Effect.flip(admit(manifest, JSON.stringify(row)));
      for (const text of [offlineMachineKey, offlineStorefront, 'guestProof', ...Object.values(catalog)]) {
        expect(JSON.stringify({ manifest, row })).not.toContain(text);
      }
      for (const patch of [
        { guestProof: { ...guestProof } },
        { catalog: { ...catalog } },
        { catalog: { ...catalog, hiddenVariant: catalog.permitted } },
        { projectionRevision: `${randomUUID()}:1:2:0` },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...guest, ...patch }));
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
    }),
  );

  it.effect('rejects invalid OAuth, a session cookie, or an incorrect or incomplete public answer', () =>
    Effect.gen(function* refusedGuest() {
      for (const [target, patch] of [
        ['oauth', { status: 403 }],
        ['oauth', { body: { access_token: 'private trace' } }],
        ['oauth', { headers: new Headers({ 'cache-control': 'no-store', 'set-cookie': cookie }) }],
        ['oauth', { headers: new Headers({ 'cache-control': 'public' }) }],
        [guestTitle, { status: 503 }],
        [guestTitle, { body: page(exactSku) }],
        [guestTitle, { body: page({ ...title, productId: catalog.hidden }) }],
        [
          'guest:exactSku',
          { body: page({ ...exactSku, exactTarget: { kind: 'variant', variantId: catalog.hiddenVariant } }) },
        ],
      ] as const) {
        const { events, machineGuest } = journey((stage, reply) => (stage === target ? { ...reply, ...patch } : reply));
        const failure = yield* Effect.flip(machineGuest(`${randomUUID()}:1:2:0`));
        if (target === 'oauth') {
          expect(events).toEqual(['oauth']);
        }
        for (const text of ['private trace', offlineMachineKey, cookie, catalog.hidden]) {
          expect(String(failure)).not.toContain(text);
        }
      }
    }),
  );

  it.effect('admits only Retail for the complete signed journey, without exposing customer or Catalog data', () =>
    Effect.gen(function* signed() {
      const host = yield* input();
      const retailProof = yield* journey().run(host.projectionRevision);
      const signedInput = { ...host, artifactRef: 'h1-02-retail.jsonl', retailProof, scenario: 'retail' as const };
      const { manifest, row } = yield* produceDiscoveryEvidence(signedInput);
      const result = yield* admit(manifest, JSON.stringify(row), retailScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1704/H1-02/d24-retail/NATIVE_COMPOSITION',
      ]);
      expect(row).toMatchObject({
        caseCount: 12,
        observedSafeFields: { total: 1 },
        scopedFixtureRefs: { subjectClass: 'retail' },
      });
      const serialized = JSON.stringify({ manifest, row });
      for (const text of [
        ...Object.values(catalog),
        retail.email,
        retail.principalId,
        retail.profileId,
        retail.partyId,
        retail.bindingId,
        retail.authBindingId,
        retail.trustedOrigin,
        facts.title.query,
        facts.exactSku.query,
        cookie,
        offlinePassword,
        offlineStorefront,
        retailCursor,
        'retailProof',
      ]) {
        expect(serialized).not.toContain(text);
      }
      yield* Effect.flip(admit(manifest, JSON.stringify(row)));
      yield* Effect.flip(produceDiscoveryEvidence({ ...signedInput, catalog: { ...catalog } }));
      yield* Effect.flip(produceDiscoveryEvidence({ ...signedInput, retailProof: { ...retailProof } }));
    }),
  );

  it.effect('admits H1-04 only for a Guest listing bracketed by the same serving package attribution', () =>
    Effect.gen(function* packagingEvidence() {
      const host = yield* input();
      const { events, packaging } = journey();
      const gtinProof = yield* packaging(host.projectionRevision);
      expect(events).toEqual(['before', 'guest:packageGtin', 'after']);
      const packaged = { ...host, artifactRef: 'h1-04.jsonl', gtinProof, scenario: 'packaging' as const };
      const { manifest, row } = yield* produceDiscoveryEvidence(packaged);
      const result = yield* admit(manifest, JSON.stringify(row), gtinScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1704/H1-04/d24/NATIVE_COMPOSITION',
      ]);
      expect(row).toMatchObject({
        caseCount: 1,
        observedSafeFields: { httpStatus: 200, total: 1 },
        scopedFixtureRefs: { subjectClass: 'guest' },
      });
      const serialized = JSON.stringify({ manifest, row });
      expect(serialized).toContain('fixture:guest-czech-mug:1:permittedPackage');
      for (const text of [...Object.values(catalog), facts.packageGtin.query, 'gtinProof', offlineStorefront]) {
        expect(serialized).not.toContain(text);
      }
      yield* Effect.flip(admit(manifest, JSON.stringify(row)));
      yield* Effect.flip(produceDiscoveryEvidence({ ...packaged, gtinProof: { ...gtinProof } }));
      yield* Effect.flip(produceDiscoveryEvidence({ ...packaged, catalog: { ...catalog } }));
      yield* Effect.flip(produceDiscoveryEvidence({ ...packaged, projectionRevision: `${randomUUID()}:2:4:0` }));
      for (const stage of ['before', 'after'] as const) {
        const probe = journey();
        yield* Effect.flip(probe.packaging(host.projectionRevision, stage));
        expect(probe.events.at(-1)).toBe(stage);
      }
      const invalid = journey((_stage, reply) => ({ ...reply, body: page(exactSku) }));
      yield* Effect.flip(invalid.packaging(host.projectionRevision));
      expect(invalid.events).toEqual(['before', 'guest:packageGtin']);
    }),
  );

  it.effect('keeps Czech Current hits and the products-only setting separate and proves both on this publication', () =>
    Effect.gen(function* groupEvidence() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      const enabled = { ...host, artifactRef: 'h1-05.jsonl', scenario: 'groups' as const };
      const defaults = { ...host, artifactRef: 'h1-06-default-groups.jsonl', scenario: 'defaultGroups' as const };
      const configured = { ...host, artifactRef: 'h1-06-products-only.jsonl', scenario: 'productsOnly' as const };
      for (const [request, key, count] of [
        [enabled, groupsScenarioKey, 7],
        [defaults, defaultGroupsScenarioKey, 6],
        [configured, productsOnlyScenarioKey, 12],
      ] as const) {
        const { manifest, row } = yield* produceDiscoveryEvidence(request);
        const result = yield* admit(manifest, JSON.stringify(row), key);
        expect(result.exitCode).toBe(0);
        expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toStrictEqual([key]);
        expect(row.caseCount).toBe(count);
        expect(row.configRevision === host.composition.revision).toBe(request.scenario !== 'productsOnly');
        expect(row.observedSafeFields.total).toBeUndefined();
        for (const value of [
          groupFixture.permittedCategory,
          groupFixture.hiddenCategory,
          groupFixture.content.page.revisionId,
          groupFixture.content.article.contentId,
          ...groupFixture.limitProductIds,
          ...groupFixture.limitCategoryIds,
          ...groupFixture.content.limits.flatMap(({ contentId, useKey }) => [contentId, useKey]),
          'Kameninová',
          'Porcelánové',
        ]) {
          expect(JSON.stringify({ manifest, row })).not.toContain(value);
        }
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, groupsProof: { ...host.groupsProof } }));
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, projectionRevision: `${randomUUID()}:2:4:0` }));
      }
      yield* Effect.flip(
        produceDiscoveryEvidence({ ...configured, configurationProof: { ...host.configurationProof } }),
      );
      yield* Effect.flip(produceDiscoveryEvidence({ ...configured, productsOnlyProof: { ...host.productsOnlyProof } }));
      yield* Effect.flip(
        produceDiscoveryEvidence({
          ...configured,
          configurationProof: (yield* observations(basis)).configurationProof,
        }),
      );
    }),
  );

  it.effect('requires a recovered Guest and an actual enabled-to-disabled transition for H4-06', () =>
    Effect.gen(function* unavailable() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        artifactRef: 'h4-06.jsonl',
        scenario: 'unavailable' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), unavailableScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1707/H4-06/d24/NATIVE_COMPOSITION',
      ]);
      expect(row).toMatchObject({
        caseCount: 14,
        fixtureId: truthfulOutcomes,
        observedSafeFields: { httpStatus: 503, outcomeCode: 'UNAVAILABLE' },
        projectionRevision: basis.projectionRevision,
      });
      expect(row.configRevision).not.toBe(basis.composition.revision);
      const other = yield* observations(basis);
      for (const patch of [
        { guestProof: { ...host.guestProof } },
        { guestProof: yield* journey().machineGuest(`${randomUUID()}:2:4:0`) },
        { groupsProof: other.groupsProof },
        { productsOnlyProof: other.productsOnlyProof },
        { configurationProof: other.configurationProof },
        { policyIsolationProof: other.policyIsolationProof },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      for (const text of [...Object.values(catalog), 'SEARCH_UNAVAILABLE', offlineMachineKey, offlineStorefront]) {
        expect(JSON.stringify({ manifest, row })).not.toContain(text);
      }
    }),
  );

  it.effect('accepts a former hit denied at detail only for the actual revoked owner journey', () =>
    Effect.gen(function* revokedDetail() {
      const host = yield* input();
      const detailProof = yield* detailJourney(host.projectionRevision).run;
      const scenario = {
        ...host,
        ...(yield* observations(host)),
        artifactRef: 'h1-07.jsonl',
        detailProof,
        scenario: 'detail' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(scenario);
      const result = yield* admit(manifest, JSON.stringify(row), detailScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1704/H1-07/d24/NATIVE_COMPOSITION',
      ]);
      expect(row.caseCount).toBe(2);
      const cursor = yield* produceDiscoveryEvidence({
        ...scenario,
        artifactRef: cursorArtifactRef,
        scenario: 'cursor',
      });
      expect(row.configRevision).not.toBe(cursor.row.configRevision);
      const other = yield* observations(host);
      for (const rankingProof of [{ ...scenario.rankingProof }, other.rankingProof]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...scenario, rankingProof }));
      }
      yield* Effect.flip(admit(manifest, JSON.stringify(row)));
      yield* Effect.flip(produceDiscoveryEvidence({ ...scenario, detailProof: { ...detailProof } }));
      yield* Effect.flip(produceDiscoveryEvidence({ ...scenario, projectionRevision: `${randomUUID()}:2:4:0` }));
    }),
  );

  it.effect('requires split SKU witnesses and coherent two-axis facets on both sides of the same activation', () =>
    Effect.gen(function* compatibility() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        artifactRef: compatibilityArtifactRef,
        scenario: 'compatibility' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), compatibilityScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        compatibilityScenarioKey,
      ]);
      expect(row).toMatchObject({
        caseCount: 16,
        fixtureId: structuredCorrectness,
        observedSafeFields: { httpStatus: 200 },
        projectionRevision: host.projectionRevision,
      });
      expect(row.observedSafeFields.fixtureRecordRefs).toEqual(
        [
          'setProduct6',
          'redVariant',
          'blueVariant',
          'colorAxis',
          'redValue',
          'blueValue',
          'redSku',
          'sizeAxis',
          'smallValue',
          'largeValue',
        ].map((label) => `fixture:guest-czech-mug:1:${label}`),
      );
      expect(row.configRevision).not.toBe(host.composition.revision);
      expect(row.observedSafeFields.total).toBeUndefined();
      const other = yield* observations(basis);
      for (const patch of [
        { compatibilityProof: { ...host.compatibilityProof } },
        { compatibilityProof: other.compatibilityProof },
        { axis: { ...axis, blueId: axis.redId, redId: axis.blueId } },
        { axis: { ...axis, sizeAttributeId: randomUUID() } },
        { axis: { ...axis, largeId: axis.smallId, smallId: axis.largeId } },
        { axis: { ...axis, redVariantId: randomUUID() } },
        { limitProductIds: host.limitProductIds.toReversed() },
        { productsOnlyProof: other.productsOnlyProof },
        { configurationProof: other.configurationProof },
        { groupsProof: other.groupsProof },
        { productsOnlyProof: { ...host.productsOnlyProof } },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [...Object.values({ ...axis }), axisSku, offlineStorefront]) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  for (const [scenario, key, expectedKey, artifactRef, caseCount] of [
    ['facets', facetsScenarioKey, 'commerce/#1706/H3-05/d24/NATIVE_COMPOSITION', 'h3-05.jsonl', 20],
    ['facetRelevance', facetRelevanceScenarioKey, 'commerce/#1708/H5-R06/d24/NATIVE_COMPOSITION', 'h5-r06.jsonl', 23],
  ] as const) {
    it.effect(`admits ${scenario} only with matching measured facets, activation and policy`, () =>
      Effect.gen(function* facetEvidence() {
        const basis = yield* input();
        const host = {
          ...basis,
          ...(yield* observations(basis)),
          questionsProof: yield* questionObservations(basis.projectionRevision),
        };
        const request = { ...host, artifactRef, scenario };
        const { manifest, row } = yield* produceDiscoveryEvidence(request);
        const result = yield* admit(manifest, JSON.stringify(row), key);
        expect(result.exitCode).toBe(0);
        expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([expectedKey]);
        yield* Effect.flip(
          admit(manifest, JSON.stringify(row), scenario === 'facets' ? facetRelevanceScenarioKey : facetsScenarioKey),
        );
        const compatibility = yield* produceDiscoveryEvidence({
          ...host,
          artifactRef: compatibilityArtifactRef,
          scenario: 'compatibility',
        });
        expect(row).toMatchObject({
          caseCount,
          configRevision: compatibility.row.configRevision,
          fixtureId: structuredCorrectness,
          projectionRevision: host.projectionRevision,
        });
        const labels = [
          'setProduct6',
          'redVariant',
          'blueVariant',
          'colorAxis',
          'redValue',
          'blueValue',
          'redSku',
          'sizeAxis',
          'smallValue',
          'largeValue',
          'capacityAxis',
          'mlUnit',
          'incompatibleUnit',
        ];
        if (scenario === 'facetRelevance') {
          labels.push(
            'browseCategory',
            'browseChild',
            'permitted',
            'hidden',
            'setProduct1',
            'setProduct2',
            'setProduct3',
            'setProduct4',
            'setProduct5',
          );
          for (const patch of [
            { browseCategory: browseChild },
            { browseChild: browseCategory },
            { questionsProof: { ...host.questionsProof } },
            { questionsProof: yield* questionObservations(`${randomUUID()}:3:6:0`) },
          ]) {
            yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
          }
        }
        const fixtureRecordRefs = labels.map((label) => `fixture:guest-czech-mug:1:${label}`);
        expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs });
        expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
        const other = yield* observations(basis);
        for (const patch of [
          { compatibilityProof: { ...host.compatibilityProof } },
          { compatibilityProof: other.compatibilityProof },
          { axis: { ...axis, unitId: randomUUID() } },
          { axis: { ...axis, foreignUnitId: randomUUID() } },
          { axis: { ...axis, capacityAttributeId: randomUUID() } },
          { axis: { ...axis, redVariantId: randomUUID() } },
          { limitProductIds: host.limitProductIds.toReversed() },
          { projectionRevision: `${randomUUID()}:3:6:0` },
          { configurationProof: other.configurationProof },
          { productsOnlyProof: other.productsOnlyProof },
          { groupsProof: other.groupsProof },
          { policyIsolationProof: { ...host.policyIsolationProof } },
          { policyIsolationProof: other.policyIsolationProof },
        ]) {
          yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
        }
        const serialized = JSON.stringify({ manifest, row });
        for (const value of [
          ...Object.values({ ...axis }),
          ...Object.values(catalog),
          ...host.limitProductIds,
          browseCategory,
          browseChild,
          axisSku,
          offlineStorefront,
          'compatibilityProof',
          'policyIsolationProof',
          'questionsProof',
        ]) {
          expect(serialized).not.toContain(value);
        }
      }),
    );
  }

  it.effect('requires the live Content lifecycle and both locale publications, not just group hits', () =>
    Effect.gen(function* publication() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        artifactRef: 'h3-07.jsonl',
        scenario: 'publication' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), publicationScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        publicationScenarioKey,
      ]);
      expect(row).toMatchObject({
        caseCount: 12,
        configRevision: host.composition.revision,
        fixtureId: structuredCorrectness,
        projectionRevision: `cs-CZ:${host.projectionRevision}:en-US:${host.englishProjectionRevision}`,
        scopedFixtureRefs: { locale: 'cs-CZ', subjectClass: 'guest' },
      });
      expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs: manifest.fixtures[0]?.recordRefs });
      const other = yield* observations(basis);
      for (const patch of [
        { publicationProof: { ...host.publicationProof } },
        { publicationProof: other.publicationProof },
        { englishProjectionRevision: other.englishProjectionRevision },
        { groupsProof: other.groupsProof },
        { catalog: { ...catalog } },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        detail.contentId,
        detail.variantId,
        detail.revisionId,
        detail.title,
        detail.useKey,
        draftRevisionId,
        draftTitle,
        token,
      ]) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect('requires same-session Retail, recovered Guest and both policy and locale retries together', () =>
    Effect.gen(function* retry() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        artifactRef: 'h4-13.jsonl',
        retailProof: yield* journey().run(basis.projectionRevision),
        scenario: 'retry' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), retryScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        retryScenarioKey,
      ]);
      expect(row).toMatchObject({
        caseCount: 28,
        fixtureId: truthfulOutcomes,
        projectionRevision: `cs-CZ:${host.projectionRevision}:en-US:${host.englishProjectionRevision}`,
        scopedFixtureRefs: { locale: 'cs-CZ', subjectClass: 'guest' },
      });
      expect(row.configRevision).not.toBe(host.composition.revision);
      expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs: manifest.fixtures[0]?.recordRefs });
      const other = yield* observations(basis);
      for (const patch of [
        { retailProof: { ...host.retailProof } },
        { retailProof: yield* journey().run(other.englishProjectionRevision) },
        { compatibilityProof: other.compatibilityProof },
        { guestProof: { ...host.guestProof } },
        { englishProjectionRevision: other.englishProjectionRevision },
        { localeProof: other.localeProof },
        { cursorProof: other.cursorProof },
        { configurationProof: other.configurationProof },
        { productsOnlyProof: other.productsOnlyProof },
        { policyIsolationProof: other.policyIsolationProof },
        { groupsProof: other.groupsProof },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        cookie,
        retail.principalId,
        retail.profileId,
        offlineStorefront,
        'nextCursor',
        ...Object.values(catalog),
      ]) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect('pins the second fieldset activation and admits only the scoped Guest A record references', () =>
    Effect.gen(function* fieldset() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      const request = { ...host, artifactRef: fieldsetArtifactRef, scenario: 'fieldset' as const };
      const { first, second } = host.tenants;
      const { manifest, row } = yield* produceDiscoveryEvidence(request);
      const result = yield* admit(manifest, JSON.stringify(row), fieldsetScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1706/H3-11/d24/NATIVE_COMPOSITION',
      ]);
      const { row: aOnly } = yield* produceDiscoveryEvidence({
        ...host,
        artifactRef: compatibilityArtifactRef,
        scenario: 'compatibility',
      });
      const projectionRevision = `a:cs-CZ:${host.projectionRevision}:en-US:${host.englishProjectionRevision}:b:cs-CZ:${second.projectionRevision}:en-US:${second.englishProjectionRevision}`;
      expect(row.configRevision).toMatch(/^[a-f0-9]{64}$/u);
      expect(row.configRevision).not.toBe(aOnly.configRevision);
      expect(manifest.basis).toMatchObject({ configRevision: row.configRevision, projectionRevision });
      expect(row).toMatchObject({
        caseCount: 92,
        fixtureId: structuredCorrectness,
        projectionRevision,
        scopedFixtureRefs: {
          legalEntity: 'synthetic-le-a',
          locale: 'cs-CZ',
          storefront: 'synthetic-storefront-a',
          subjectClass: 'guest',
          tenant: 'synthetic-tenant-a',
        },
      });
      const fixtureRecordRefs = [
        'selectedPage',
        'secondPage',
        'sharedApp',
        'secondProduct1',
        'setProduct6',
        'colorAxis',
        'sizeAxis',
        'capacityAxis',
        'rankProduct2',
        'rankProduct3',
        'rankingRule',
      ].map((label) => `fixture:guest-czech-mug:1:${label}`);
      expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
      expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs });
      for (const key of [compatibilityScenarioKey, rankingScenarioKey, foreignContextScenarioKey]) {
        yield* Effect.flip(admit(manifest, JSON.stringify(row), key));
      }
      yield* Effect.flip(
        admit(manifest, JSON.stringify({ ...row, configRevision: aOnly.configRevision }), fieldsetScenarioKey),
      );
      const other = yield* observations(basis);
      for (const patch of [
        { fieldsetProof: { ...host.fieldsetProof } },
        { fieldsetProof: other.fieldsetProof },
        { rankingProof: { ...host.rankingProof } },
        { rankingProof: other.rankingProof },
        { tenantsProof: { ...host.tenantsProof } },
        { tenantsProof: other.tenantsProof },
        { compatibilityProof: { ...host.compatibilityProof } },
        { compatibilityProof: other.compatibilityProof },
        { configurationProof: { ...host.configurationProof } },
        { groupsProof: { ...host.groupsProof } },
        { productsOnlyProof: { ...host.productsOnlyProof } },
        { axis: { ...axis, capacityAttributeId: randomUUID() } },
        { configurationProof: other.configurationProof },
        { groupsProof: other.groupsProof },
        { productsOnlyProof: other.productsOnlyProof },
        { policyIsolationProof: { ...host.policyIsolationProof } },
        { policyIsolationProof: other.policyIsolationProof },
        { rankingProductIds: rankingProductIds.toReversed() },
        { limitProductIds: host.limitProductIds.toReversed() },
        { axis: { ...axis, sizeAttributeId: randomUUID() } },
        { tenants: { first: { ...first, marketId: randomUUID() }, second } },
        { tenants: { first, second: { ...second, storefrontAppId: randomUUID() } } },
        {
          tenants: { first, second: { ...second, productIds: [second.productIds[1], second.productIds[0]] as const } },
        },
        { tenants: { first, second: { ...second, englishProjectionRevision: host.projectionRevision } } },
        { englishProjectionRevision: second.englishProjectionRevision },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row }).replaceAll(projectionRevision, '');
      for (const value of [
        ...Object.values(first),
        ...Object.values({ ...axis }),
        ...rankingProductIds,
        ...host.limitProductIds,
        ...second.productIds,
        ...second.variantIds,
        second.tenantId,
        second.storefrontAppId,
        groupFixture.content.page.contentId,
        'Horní hrnek průvodce',
        'offline-second-bearer',
        'offline-category-bearer',
        'activationId',
        'validationId',
        'fieldsetProof',
        'rankingProof',
        'tenantsProof',
        'compatibilityProof',
        'policyIsolationProof',
        axisSku,
      ]) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect('binds foreign context, tenant and guest rows to one activation and four scoped lanes', () =>
    Effect.gen(function* tenantIsolation() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      const other = yield* observations(basis);
      const { first, second } = host.tenants;
      const lexical = yield* produceDiscoveryEvidence({
        ...host,
        artifactRef: czechLexicalArtifactRef,
        scenario: 'czechLexical',
      });
      const { configRevision } = lexical.row;
      const projectionRevision = `a:cs-CZ:${host.projectionRevision}:en-US:${host.englishProjectionRevision}:b:cs-CZ:${second.projectionRevision}:en-US:${second.englishProjectionRevision}`;
      const tenantLabels = [
        'permitted',
        'permittedVariant',
        'setProduct1',
        'setProduct3',
        'setProduct5',
        'englishRule',
        'secondProduct1',
        'secondVariant1',
        'secondProduct2',
        'sharedSku',
        'sharedApp',
      ];
      const foreignLabels = [
        ...tenantLabels,
        'setProduct6',
        'redVariant',
        'blueVariant',
        'colorAxis',
        'redValue',
        'blueValue',
        'redSku',
      ];
      const guestLabels = ['permitted', 'hidden', 'denied', 'secondProduct1', 'secondProduct2'];
      const scenarios = [
        ['foreignContext', foreignContextScenarioKey, 'a', 'cs-CZ', 'h1-08', 'owner', 42, foreignLabels],
        ['tenantA', tenantAScenarioKey, 'a', 'cs-CZ', 'h2-01', 'tenant', 18, tenantLabels],
        ['tenantB', tenantBScenarioKey, 'b', 'en-US', 'h2-01', 'tenant', 18, tenantLabels],
        ['guestA', guestAScenarioKey, 'a', 'cs-CZ', 'h2-02', 'guest', 6, guestLabels],
        ['guestB', guestBScenarioKey, 'b', 'en-US', 'h2-02', 'guest', 6, guestLabels],
      ] as const;
      for (const [scenario, key, suffix, locale, requirement, family, caseCount, labels] of scenarios) {
        const fixtureRecordRefs = labels.map((label) => `fixture:guest-czech-mug:1:${label}`);
        const foreign = scenario === 'foreignContext';
        const artifactRef = foreign ? 'h1-08.jsonl' : `${requirement}-${family}-${suffix}.jsonl`;
        const request = { ...host, artifactRef, scenario };
        const { manifest, row } = yield* produceDiscoveryEvidence(request);
        const result = yield* admit(manifest, JSON.stringify(row), key);
        expect(result.exitCode).toBe(0);
        expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
          foreign
            ? 'commerce/#1704/H1-08/d24/NATIVE_COMPOSITION'
            : `commerce/#1705/${requirement.toUpperCase()}/d24-${family}-${suffix}/NATIVE_COMPOSITION`,
        ]);
        expect(manifest.basis).toMatchObject({ configRevision, projectionRevision });
        expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
        expect(row).toMatchObject({
          caseCount,
          configRevision,
          fixtureId: foreign ? 'd24-owner-journey' : 'disclosure-isolation',
          projectionRevision,
          scopedFixtureRefs: {
            legalEntity: `synthetic-le-${suffix}`,
            locale,
            storefront: `synthetic-storefront-${suffix}`,
            subjectClass: 'guest',
            tenant: `synthetic-tenant-${suffix}`,
          },
        });
        expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs });
        const serialized = JSON.stringify({ manifest, row }).replaceAll(projectionRevision, '');
        for (const value of [
          ...Object.values(first),
          ...Object.values(catalog),
          ...host.limitProductIds,
          ...second.productIds,
          ...second.variantIds,
          second.tenantId,
          second.clientId,
          second.marketId,
          second.legalEntityId,
          second.storefrontRegistrationId,
          facts.intent.permittedSku,
          'offline-category-bearer',
          'offline-second-bearer',
          'v1.fixture.',
          'Kameninová sada jantarová',
          'tenantsProof',
        ]) {
          expect(serialized).not.toContain(value);
        }
        if (foreign) {
          for (const value of [...Object.values({ ...axis }), 'compatibilityProof', 'policyIsolationProof', axisSku]) {
            expect(serialized).not.toContain(value);
          }
          for (const otherKey of [detailScenarioKey, policyIsolationScenarioKey, discoveryScenarioKey]) {
            yield* Effect.flip(admit(manifest, JSON.stringify(row), otherKey));
          }
          for (const patch of [
            { compatibilityProof: { ...host.compatibilityProof } },
            { compatibilityProof: other.compatibilityProof },
            { policyIsolationProof: { ...host.policyIsolationProof } },
            { policyIsolationProof: other.policyIsolationProof },
            { axis: { ...axis, redVariantId: randomUUID() } },
            { axis: { ...axis, foreignUnitId: randomUUID() } },
            { configurationProof: { ...host.configurationProof } },
            { productsOnlyProof: { ...host.productsOnlyProof } },
            { groupsProof: { ...host.groupsProof } },
          ]) {
            yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
          }
        }
        for (const [, otherKey] of scenarios) {
          if (otherKey !== key) {
            yield* Effect.flip(admit(manifest, JSON.stringify(row), otherKey));
          }
        }
        const mixed = { ...row.scopedFixtureRefs, tenant: `synthetic-tenant-${suffix === 'a' ? 'b' : 'a'}` };
        yield* Effect.flip(admit(manifest, JSON.stringify({ ...row, scopedFixtureRefs: mixed }), key));
        for (const lane of [
          host.projectionRevision,
          host.englishProjectionRevision,
          second.projectionRevision,
          second.englishProjectionRevision,
        ]) {
          expect(serialized).not.toContain(lane.split(':')[0]);
          const forged = projectionRevision.replace(lane, `${randomUUID()}:2:4:0`);
          yield* Effect.flip(admit(manifest, JSON.stringify({ ...row, projectionRevision: forged }), key));
        }
        for (const patch of [
          { tenantsProof: { ...host.tenantsProof } },
          { tenantsProof: other.tenantsProof },
          { productsOnlyProof: other.productsOnlyProof },
          { tenants: other.tenants },
          { tenants: { first: { ...first, deniedProductId: randomUUID() }, second } },
          { tenants: { first: { ...first, deniedVariantId: randomUUID() }, second } },
          { tenants: { first, second: { ...second, legalEntityId: first.legalEntityId } } },
          { configurationProof: other.configurationProof },
          { groupsProof: other.groupsProof },
          { limitProductIds: host.limitProductIds.toReversed() },
          { projectionRevision: `${randomUUID()}:3:6:0` },
          { englishProjectionRevision: second.englishProjectionRevision },
          { tenants: { first, second: { ...second, projectionRevision: `${randomUUID()}:2:4:0` } } },
          { tenants: { first, second: { ...second, englishProjectionRevision: `${randomUUID()}:2:4:0` } } },
        ]) {
          yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
        }
      }
    }),
  );

  it.effect('admits only the English locale change bound to the activated Czech cursor and both projections', () =>
    Effect.gen(function* localeChange() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        artifactRef: 'h2-05-locale-changed.jsonl',
        scenario: 'localeChanged' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), localeChangedScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1705/H2-05/d24-locale-changed/NATIVE_COMPOSITION',
      ]);
      const projectionRevision = `cs-CZ:${host.projectionRevision}:en-US:${host.englishProjectionRevision}`;
      expect(manifest.basis.projectionRevision).toBe(projectionRevision);
      expect(row).toMatchObject({
        caseCount: 4,
        projectionRevision,
        scopedFixtureRefs: { locale: 'en-US', subjectClass: 'guest' },
      });
      const cursor = yield* produceDiscoveryEvidence({ ...host, artifactRef: cursorArtifactRef, scenario: 'cursor' });
      expect(row.configRevision).toBe(cursor.row.configRevision);
      expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs: manifest.fixtures[0]?.recordRefs });
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        ...Object.values(catalog),
        ...groupFixture.limitProductIds,
        'Highland mug - visible',
        setQuery,
        facts.exactSku.query,
        'nextCursor',
        'localeProof',
        'cursorProof',
      ]) {
        expect(serialized).not.toContain(value);
      }
      for (const patch of [
        { scopedFixtureRefs: { ...row.scopedFixtureRefs, locale: 'cs-CZ' } },
        { projectionRevision: host.projectionRevision },
        { projectionRevision: `cs-CZ:${host.projectionRevision}:en-US:${randomUUID()}:2:4:0` },
        { configRevision: host.composition.revision },
      ]) {
        yield* Effect.flip(admit(manifest, JSON.stringify({ ...row, ...patch }), localeChangedScenarioKey));
      }
      yield* Effect.flip(admit(manifest, JSON.stringify(row), revokedScenarioKey));
      const other = yield* observations(basis);
      for (const patch of [
        { localeProof: { ...host.localeProof } },
        { englishProjectionRevision: other.englishProjectionRevision, localeProof: other.localeProof },
        { englishProjectionRevision: other.englishProjectionRevision },
        { englishProjectionRevision: host.projectionRevision },
        { projectionRevision: `${randomUUID()}:2:4:0` },
        { configurationProof: other.configurationProof },
        { cursorProof: other.cursorProof },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
    }),
  );

  it.effect('binds the hidden draft to the observed groups, scope and unchanged serving seal', () =>
    Effect.gen(function* hidden() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)), scenario: 'hidden' as const };
      const other = yield* observations(basis);
      for (const patch of [
        { hiddenProof: other.hiddenProof },
        { groupsProof: other.groupsProof },
        { axis: { ...axis, redId: randomUUID() } },
        { limitProductIds: host.limitProductIds.toReversed() },
        { tenants: other.tenants },
        { composition: (yield* input()).composition },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      for (const fault of ['touched', 'missing count', 'changed seal', 'changed manifest', 'draft leaked'] as const) {
        yield* Effect.flip(runHidden(host, fault));
      }
    }),
  );

  it.effect('admits each disclosure control only with matching positive controls and publication pins', () =>
    Effect.gen(function* isolation() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      for (const [scenario, key, status, proof, count] of [
        ['hidden', hiddenScenarioKey, undefined, 'hiddenProof', 23],
        ['revoked', revokedScenarioKey, undefined, 'revocationProof', 3],
        ['privateFacts', privateFactsScenarioKey, 200, 'privateFactsProof', 6],
        ['staffRefusal', staffRefusalScenarioKey, 400, 'staffRefusalProof', 24],
        ['policyIsolation', policyIsolationScenarioKey, undefined, 'policyIsolationProof', 16],
        ['cursor', cursorScenarioKey, undefined, 'cursorProof', 6],
      ] as const) {
        const request = { ...host, artifactRef: `${scenario}.jsonl`, scenario };
        const { manifest, row } = yield* produceDiscoveryEvidence(request);
        const result = yield* admit(manifest, JSON.stringify(row), key);
        expect(result.exitCode).toBe(0);
        expect(result.rows.filter(({ status: state }) => state === 'PASS').map(searchEvidenceRowKey)).toStrictEqual([
          key,
        ]);
        expect(row).toMatchObject({
          caseCount: count,
          fixtureId: 'disclosure-isolation',
          scopedFixtureRefs: { subjectClass: 'guest' },
        });
        expect(row.observedSafeFields.httpStatus).toBe(status);
        expect(row.observedSafeFields.total).toBeUndefined();
        expect(row.configRevision === host.composition.revision).toBe(
          scenario === 'privateFacts' || scenario === 'staffRefusal',
        );
        const serialized = JSON.stringify({ manifest, row });
        for (const value of [
          ...Object.values(catalog),
          ...groupFixture.limitProductIds,
          groupFixture.content.draftRevisionId,
          ...Object.values(hiddenDraft),
          'draftInsertCount',
          'oldestImpactAt',
          'offline-catalog',
          ...Object.values({ ...axis }),
          'Redakčníkartotéka',
          'ARCHIVEX92741',
          'Privátníobklad',
          'Interníkartonáž',
          'zirkonelka',
          'principalId',
          'nextCursor',
          offlineStorefront,
          proof,
        ]) {
          expect(serialized).not.toContain(value);
        }
        yield* Effect.flip(admit(manifest, JSON.stringify(row), guestScenarioKey));
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, [proof]: { ...host[proof] } }));
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, groupsProof: { ...host.groupsProof } }));
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, catalog: { ...catalog } }));
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, projectionRevision: `${randomUUID()}:2:4:0` }));
      }
      yield* Effect.flip(
        produceDiscoveryEvidence({ ...host, guestProof: { ...host.guestProof }, scenario: 'staffRefusal' }),
      );
      const other = yield* observations(basis);
      yield* Effect.flip(produceDiscoveryEvidence({ ...host, cursorProof: other.cursorProof, scenario: 'cursor' }));
      const unsafe = { ...host, scenario: 'policyIsolation' as const };
      yield* Effect.flip(produceDiscoveryEvidence({ ...unsafe, policyIsolationProof: other.policyIsolationProof }));
      yield* Effect.flip(produceDiscoveryEvidence({ ...unsafe, productsOnlyProof: other.productsOnlyProof }));
      const denied = { ...host, scenario: 'revoked' as const };
      yield* Effect.flip(produceDiscoveryEvidence({ ...denied, detailProof: other.detailProof }));
      yield* Effect.flip(produceDiscoveryEvidence({ ...denied, revocationProof: other.revocationProof }));
      yield* Effect.flip(produceDiscoveryEvidence({ ...denied, productsOnlyProof: { ...host.productsOnlyProof } }));
    }),
  );

  it.effect('binds stale ordered-page evidence to both the live traversal and that same denial', () =>
    Effect.gen(function* order() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)), scenario: 'order' as const };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), orderScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        orderScenarioKey,
      ]);
      expect(row).toMatchObject({
        caseCount: 5,
        fixtureId: truthfulOutcomes,
        observedSafeFields: { httpStatus: 409, outcomeCode: 'RESTART_REQUIRED' },
      });
      expect(row.observedSafeFields.total).toBeUndefined();
      expect(row.configRevision).not.toBe(host.composition.revision);
      const other = yield* observations(basis);
      for (const patch of [
        { hiddenProof: other.hiddenProof },
        { orderProof: { ...host.orderProof } },
        { orderProof: other.orderProof },
        { revocationProof: other.revocationProof },
        { cursorProof: other.cursorProof },
        { detailProof: other.detailProof },
        { configurationProof: other.configurationProof },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [...groupFixture.limitProductIds, setQuery, 'nextCursor', 'orderProof']) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect('admits partial and complete omissions only for the same verified order chain', () =>
    Effect.gen(function* omissions() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      const other = yield* observations(basis);
      for (const [scenario, key, caseCount] of [
        ['partialOmission', partialOmissionScenarioKey, 2],
        ['allOmitted', allOmittedScenarioKey, 3],
      ] as const) {
        const { manifest, row } = yield* produceDiscoveryEvidence({ ...host, scenario });
        const result = yield* admit(manifest, JSON.stringify(row), key);
        expect(result.exitCode).toBe(0);
        expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([key]);
        expect(row).toMatchObject({ caseCount, fixtureId: truthfulOutcomes, observedSafeFields: { httpStatus: 200 } });
        expect(row.observedSafeFields.outcomeCode).toBeUndefined();
        for (const patch of [
          { omissionProof: { ...host.omissionProof } },
          { omissionProof: other.omissionProof },
          { orderProof: other.orderProof },
          { revocationProof: other.revocationProof },
          { cursorProof: other.cursorProof },
          { detailProof: other.detailProof },
          { configurationProof: other.configurationProof },
        ]) {
          yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch, scenario }));
        }
      }
    }),
  );

  it.effect('admits exact-code and outcome rows only on the tested publication and with matching controls', () =>
    Effect.gen(function* questionEvidence() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        gtinProof: yield* journey().packaging(basis.projectionRevision),
        questionsProof: yield* questionObservations(basis.projectionRevision),
      };
      for (const [scenario, key, count, status, outcomeCode] of [
        ['normalizedSku', normalizedSkuScenarioKey, 12, 200, undefined],
        ['attributedGtin', attributedGtinScenarioKey, 9, 200, undefined],
        ['historicalSku', historicalSkuScenarioKey, 3, 200, undefined],
        ['dualMatch', dualMatchScenarioKey, 6, 200, undefined],
        ['subtree', subtreeScenarioKey, 3, 200, undefined],
        ['blank', blankScenarioKey, 4, 200, 'EMPTY_QUERY'],
        ['invalid', invalidScenarioKey, 3, 400, 'INVALID'],
        ['empty', emptyScenarioKey, 3, 200, 'HEALTHY_EMPTY'],
      ] as const) {
        const request = { ...host, artifactRef: `${scenario}.jsonl`, scenario };
        const { manifest, row } = yield* produceDiscoveryEvidence(request);
        const result = yield* admit(manifest, JSON.stringify(row), key);
        expect(result.exitCode).toBe(0);
        expect(result.rows.filter(({ status: state }) => state === 'PASS').map(searchEvidenceRowKey)).toStrictEqual([
          key,
        ]);
        expect(row).toMatchObject({
          caseCount: count,
          configRevision: host.composition.revision,
          fixtureId: outcomeCode === undefined ? structuredCorrectness : truthfulOutcomes,
          observedSafeFields: { httpStatus: status },
        });
        expect(row.observedSafeFields.outcomeCode).toBe(outcomeCode);
        const serialized = JSON.stringify({ manifest, row });
        for (const value of [
          ...Object.values(catalog),
          facts.exactSku.query,
          facts.packageGtin.query,
          browseCategory,
          browseChild,
          dualVariantId,
          ...groupFixture.limitProductIds,
          'MODRÁ',
          'MODRA',
          'LEGACY-CUP-7149',
          'zzqvnotfound',
          'questionsProof',
        ]) {
          expect(serialized).not.toContain(value);
        }
        yield* Effect.flip(admit(manifest, JSON.stringify(row), guestScenarioKey));
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, questionsProof: { ...host.questionsProof } }));
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, groupsProof: { ...host.groupsProof } }));
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, guestProof: { ...host.guestProof } }));
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, projectionRevision: `${randomUUID()}:2:4:0` }));
      }
      yield* Effect.flip(produceDiscoveryEvidence({ ...host, dualVariantId: randomUUID(), scenario: 'dualMatch' }));
      yield* Effect.flip(
        produceDiscoveryEvidence({
          ...host,
          limitProductIds: groupFixture.limitProductIds.toReversed(),
          scenario: 'dualMatch',
        }),
      );
      yield* Effect.flip(produceDiscoveryEvidence({ ...host, browseChild: randomUUID(), scenario: 'subtree' }));
      yield* Effect.flip(produceDiscoveryEvidence({ ...host, browseCategory: browseChild, scenario: 'subtree' }));
      yield* Effect.flip(
        produceDiscoveryEvidence({ ...host, gtinProof: { ...host.gtinProof }, scenario: 'attributedGtin' }),
      );
    }),
  );

  it.effect('admits default relevance only for both exact variants and the three observed products', () =>
    Effect.gen(function* relevance() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        artifactRef: 'h5-r01.jsonl',
        questionsProof: yield* questionObservations(basis.projectionRevision),
        scenario: 'relevance' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), relevanceScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1708/H5-R01/d24/NATIVE_COMPOSITION',
      ]);
      expect(row).toMatchObject({
        caseCount: 6,
        configRevision: host.composition.revision,
        fixtureId: structuredCorrectness,
        projectionRevision: host.projectionRevision,
      });
      expect(row.observedSafeFields).toStrictEqual({
        fixtureRecordRefs: [
          'setProduct4',
          'setProduct5',
          'setProduct6',
          'redVariant',
          'redSku',
          'gtinVariant',
          'variantGtin',
        ].map((label) => `fixture:guest-czech-mug:1:${label}`),
        httpStatus: 200,
        total: 2,
      });
      yield* Effect.flip(admit(manifest, JSON.stringify(row), dualMatchScenarioKey));
      for (const patch of [
        { questionsProof: { ...host.questionsProof } },
        { questionsProof: yield* questionObservations(`${randomUUID()}:2:4:0`) },
        { catalog: { ...catalog } },
        { axis: { ...axis, redVariantId: randomUUID() } },
        { gtinVariantId: randomUUID() },
        ...[3, 4, 5].map((index) => ({ limitProductIds: host.limitProductIds.with(index, randomUUID()) })),
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        axis.redVariantId,
        gtinVariantId,
        ...host.limitProductIds,
        ...rankings.map(({ query }) => query),
        'questionsProof',
      ]) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect('admits H5-R05 only for the same two tenants, Retail override, codes and publication lifecycle', () =>
    Effect.gen(function* safeRelevance() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        artifactRef: 'h5-r05.jsonl',
        gtinProof: yield* journey().packaging(basis.projectionRevision),
        questionsProof: yield* questionObservations(basis.projectionRevision),
        retailProof: yield* journey().run(basis.projectionRevision),
        scenario: 'safeRelevance' as const,
      };
      const { first, second } = host.tenants;
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), safeRelevanceScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1708/H5-R05/d24/NATIVE_COMPOSITION',
      ]);
      const { row: tenant } = yield* produceDiscoveryEvidence({
        ...host,
        artifactRef: 'h2-01-tenant-a.jsonl',
        scenario: 'tenantA',
      });
      const projectionRevision = `a:cs-CZ:${host.projectionRevision}:en-US:${host.englishProjectionRevision}:b:cs-CZ:${second.projectionRevision}:en-US:${second.englishProjectionRevision}`;
      expect(row).toMatchObject({
        caseCount: 98,
        configRevision: tenant.configRevision,
        fixtureId: structuredCorrectness,
        projectionRevision,
      });
      const fixtureRecordRefs = [
        'hidden',
        'denied',
        'draftPage',
        'withdrawnPage',
        'secondProduct1',
        'retailDenied',
        'sharedSku',
        'permittedPackage',
        'absentVariant',
      ].map((label) => `fixture:guest-czech-mug:1:${label}`);
      expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
      expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs });
      for (const key of [
        tenantAScenarioKey,
        guestAScenarioKey,
        retailScenarioKey,
        relevanceScenarioKey,
        publicationScenarioKey,
      ]) {
        yield* Effect.flip(admit(manifest, JSON.stringify(row), key));
      }
      for (const patch of [
        { retailProfileId: randomUUID() },
        { retailProof: { ...host.retailProof } },
        { retailProof: yield* journey().run(`${randomUUID()}:2:4:0`) },
        { questionsProof: { ...host.questionsProof } },
        { gtinProof: { ...host.gtinProof } },
        { gtinVariantId: randomUUID() },
        { compatibilityProof: { ...host.compatibilityProof } },
        { tenantsProof: { ...host.tenantsProof } },
        { publicationProof: { ...host.publicationProof } },
        { privateFactsProof: { ...host.privateFactsProof } },
        { tenants: { ...host.tenants, first: { ...first, marketId: randomUUID() } } },
        { tenants: { ...host.tenants, second: { ...second, englishProjectionRevision: host.projectionRevision } } },
        { limitProductIds: host.limitProductIds.with(1, randomUUID()) },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        retail.profileId,
        retail.principalId,
        retail.email,
        first.marketId,
        second.tenantId,
        ...host.limitProductIds,
        ...second.productIds,
        draftTitle,
        offlinePassword,
        cookie,
        retailCursor,
        'retailProof',
        setQuery,
      ]) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect('admits the private preview only for its activated draft, scope and both visible and denied products', () =>
    Effect.gen(function* preview() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      const request = { ...host, artifactRef: 'h2-09.jsonl', scenario: 'preview' as const };
      const { manifest, row } = yield* produceDiscoveryEvidence(request);
      expect(row.caseCount).toBe(7);
      const result = yield* admit(manifest, JSON.stringify(row), previewScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        previewScenarioKey,
      ]);
      const { first } = host.tenants;
      for (const patch of [
        { configurationProof: { ...host.configurationProof } },
        { groupsProof: { ...host.groupsProof } },
        { rankingProductIds: host.rankingProductIds.toReversed() },
        { tenants: { ...host.tenants, first: { ...first, tenantId: randomUUID() } } },
        { projectionRevision: `${randomUUID()}:3:6:0` },
        { catalog: { ...host.catalog, permitted: randomUUID() } },
        { catalog: { ...host.catalog, hidden: randomUUID() } },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        ...host.rankingProductIds,
        first.tenantId,
        host.catalog.hidden,
        host.catalog.permitted,
        'Bearer staff',
        'Bearer guest-',
        'executionNonce',
        'previewProof',
      ]) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect('admits H5-R02 only for the activated ranking rule and six products on the Czech projection', () =>
    Effect.gen(function* ranking() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      const request = { ...host, artifactRef: 'h5-r02.jsonl', scenario: 'ranking' as const };
      const cursor = yield* produceDiscoveryEvidence({ ...host, artifactRef: cursorArtifactRef, scenario: 'cursor' });
      const { manifest, row } = yield* produceDiscoveryEvidence(request);
      const { configRevision } = row;
      expect(configRevision).not.toBe(host.composition.revision);
      expect(configRevision).not.toBe(cursor.row.configRevision);
      const result = yield* admit(manifest, JSON.stringify(row), rankingScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1708/H5-R02/d24/NATIVE_COMPOSITION',
      ]);
      const fixtureRecordRefs = [
        'rankProduct1',
        'rankProduct2',
        'rankProduct3',
        'rankProduct4',
        'rankProduct5',
        'rankProduct6',
        'rankingRule',
      ].map((label) => `fixture:guest-czech-mug:1:${label}`);
      expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
      const { second } = host.tenants;
      const projectionRevision = `a:cs-CZ:${host.projectionRevision}:en-US:${host.englishProjectionRevision}:b:cs-CZ:${second.projectionRevision}:en-US:${second.englishProjectionRevision}`;
      expect(manifest.basis).toMatchObject({ configRevision, projectionRevision });
      expect(row).toMatchObject({
        caseCount: 12,
        configRevision,
        fixtureId: structuredCorrectness,
        projectionRevision,
        scopedFixtureRefs: { locale: 'cs-CZ', subjectClass: 'guest' },
      });
      expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs, httpStatus: 200, total: 6 });
      yield* Effect.flip(admit(manifest, JSON.stringify(row), relevanceScenarioKey));
      const other = yield* observations(basis);
      for (const patch of [
        { rankingProof: { ...host.rankingProof } },
        { rankingProof: other.rankingProof },
        { configurationProof: other.configurationProof },
        { projectionRevision: `${randomUUID()}:2:4:0` },
        { rankingProductIds: rankingProductIds.toReversed() },
        ...rankingProductIds.map((_, index) => ({
          rankingProductIds: rankingProductIds.map((id, position) => (position === index ? randomUUID() : id)),
        })),
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [...rankingProductIds, 'rankingProof']) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect(
    'pins both H5 membership rows to the same corpus and actual activation without swapping their policies',
    () =>
      Effect.gen(function* membership() {
        const basis = yield* input();
        const host = { ...basis, ...(yield* observations(basis)) };
        const other = yield* observations(basis);
        for (const [scenario, key, artifactRef] of [
          ['defaultMembership', defaultMembershipScenarioKey, 'h5-r08-default-groups.jsonl'],
          ['configuredMembership', configuredMembershipScenarioKey, 'h5-r08-products-only.jsonl'],
        ] as const) {
          const request = { ...host, artifactRef, scenario };
          const { manifest, row } = yield* produceDiscoveryEvidence(request);
          const admitted = yield* admit(manifest, JSON.stringify(row), key);
          expect(admitted.exitCode).toBe(0);
          expect(admitted.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([key]);
          expect(row).toMatchObject({
            caseCount: 6,
            fixtureId: structuredCorrectness,
            observedSafeFields: { httpStatus: 200, total: 6 },
            projectionRevision: host.projectionRevision,
          });
          expect(row.configRevision === host.composition.revision).toBe(scenario === 'defaultMembership');
          for (const patch of [
            { groupsProof: other.groupsProof },
            { configurationProof: other.configurationProof },
            { productsOnlyProof: other.productsOnlyProof },
            { limitProductIds: host.limitProductIds.toReversed() },
          ]) {
            yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
          }
          yield* Effect.flip(
            admit(
              manifest,
              JSON.stringify(row),
              scenario === 'defaultMembership' ? configuredMembershipScenarioKey : defaultMembershipScenarioKey,
            ),
          );
        }
      }),
  );

  it.effect('admits each lexical row only for its locale, activated rules and both verified projections', () =>
    Effect.gen(function* lexical() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      const other = yield* observations(basis);
      const cursor = yield* produceDiscoveryEvidence({ ...host, artifactRef: cursorArtifactRef, scenario: 'cursor' });
      expect(cursor.row.configRevision).not.toBe(host.composition.revision);
      const projectionRevision = `cs-CZ:${host.projectionRevision}:en-US:${host.englishProjectionRevision}`;
      const scenarios = [
        [
          'czechSlots',
          czechSlotsScenarioKey,
          'h3-lexical-cs.jsonl',
          'commerce/#1706/H3-LEXICAL/d24-cs/NATIVE_COMPOSITION',
          'cs-CZ',
          45,
          ['setProduct4', 'czechRule'],
        ],
        [
          'englishSlots',
          englishSlotsScenarioKey,
          'h3-lexical-en.jsonl',
          'commerce/#1706/H3-LEXICAL/d24-en/NATIVE_COMPOSITION',
          'en-US',
          30,
          ['setProduct4', 'setProduct5', 'permitted', 'englishRule'],
        ],
        [
          'czechLexical',
          czechLexicalScenarioKey,
          czechLexicalArtifactRef,
          'commerce/#1708/H5-R03/d24/NATIVE_COMPOSITION',
          'cs-CZ',
          45,
          ['setProduct4', 'czechRule'],
        ],
        [
          'englishLexical',
          englishLexicalScenarioKey,
          'h5-r04.jsonl',
          'commerce/#1708/H5-R04/d24/NATIVE_COMPOSITION',
          'en-US',
          30,
          ['setProduct4', 'setProduct5', 'permitted', 'englishRule'],
        ],
      ] as const;
      for (const [scenario, key, artifactRef, expectedKey, locale, caseCount, labels] of scenarios) {
        const request = { ...host, artifactRef, scenario };
        const { manifest, row } = yield* produceDiscoveryEvidence(request);
        const result = yield* admit(manifest, JSON.stringify(row), key);
        expect(result.exitCode).toBe(0);
        expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([expectedKey]);
        const fixtureRecordRefs = labels.map((label) => `fixture:guest-czech-mug:1:${label}`);
        expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
        expect(manifest.basis).toMatchObject({ configRevision: cursor.row.configRevision, projectionRevision });
        expect(row).toMatchObject({
          caseCount,
          configRevision: cursor.row.configRevision,
          fixtureId: structuredCorrectness,
          projectionRevision,
          scopedFixtureRefs: { locale, subjectClass: 'guest' },
        });
        expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs, httpStatus: 200 });
        for (const [, otherKey] of scenarios) {
          if (otherKey !== key) {
            yield* Effect.flip(admit(manifest, JSON.stringify(row), otherKey));
          }
        }
        for (const patch of [
          { projectionRevision: `${randomUUID()}:2:4:0` },
          { lexicalProof: { ...host.lexicalProof } },
          { lexicalProof: other.lexicalProof },
          { englishProjectionRevision: other.englishProjectionRevision },
          { limitProductIds: host.limitProductIds.toReversed() },
        ]) {
          yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
        }
      }
    }),
  );

  it.effect('admits only the pinned inventory recovery, separately from later lookup loss', () =>
    Effect.gen(function* inventory() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        artifactRef: 'h4-10.jsonl',
        scenario: 'inventory' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), inventoryScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1707/H4-10/worker/NATIVE_COMPOSITION',
      ]);
      expect(row).toMatchObject({
        caseCount: 6,
        configRevision: host.composition.revision,
        fixtureId: truthfulOutcomes,
        projectionRevision: `before:${host.inventoryStartRevision}:after:${host.initialProjectionRevision}`,
        scopedFixtureRefs: { locale: 'cs-CZ', subjectClass: 'guest' },
      });
      expect(row.observedSafeFields).toStrictEqual({
        fixtureRecordRefs: [
          'rankProduct1',
          'knownVariant',
          'revokedSku',
          'inventoryProduct',
          'inventoryVariant',
          'newSku',
        ].map((label) => `fixture:guest-czech-mug:1:${label}`),
        httpStatus: 503,
      });
      for (const key of [interruptionScenarioKey, lossScenarioKey, unavailableScenarioKey, orderScenarioKey]) {
        yield* Effect.flip(admit(manifest, JSON.stringify(row), key));
      }
      const replay = yield* runInventory(`${randomUUID()}:2:4:0`);
      for (const patch of [
        { inventoryProof: { ...host.inventoryProof } },
        { inventoryProof: replay.inventoryProof },
        { catalog: { ...catalog } },
        { inventoryStartRevision: replay.inventoryStartRevision },
        { initialProjectionRevision: host.projectionRevision },
        { inventoryProductId: randomUUID() },
        { inventoryVariantId: randomUUID() },
        { knownVariantId: randomUUID() },
        { rankingProductIds: rankingProductIds.toReversed() },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        ...Object.values(catalog),
        ...rankingProductIds,
        ...Object.values(discoveryInventory),
        host.inventoryProductId,
        host.inventoryVariantId,
        host.knownVariantId,
        'inventoryProof',
        'lossProof',
        offlineStorefront,
      ]) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect('admits only the pinned interrupted replacement and automatic retry', () =>
    Effect.gen(function* interruption() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* observations(basis)),
        artifactRef: 'h4-11.jsonl',
        scenario: 'interruption' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), interruptionScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1707/H4-11/worker/NATIVE_COMPOSITION',
      ]);
      expect(row).toMatchObject({
        caseCount: 9,
        configRevision: host.composition.revision,
        fixtureId: truthfulOutcomes,
        projectionRevision: `before:${host.interruptionStartRevision}:after:${host.inventoryStartRevision}`,
        scopedFixtureRefs: { locale: 'cs-CZ', subjectClass: 'guest' },
      });
      expect(row.observedSafeFields).toStrictEqual({
        fixtureRecordRefs: ['permitted', 'permittedVariant', 'interruptedStage', 'resumedGeneration'].map(
          (label) => `fixture:guest-czech-mug:1:${label}`,
        ),
      });
      for (const key of [inventoryScenarioKey, lossScenarioKey, retryScenarioKey]) {
        yield* Effect.flip(admit(manifest, JSON.stringify(row), key));
      }
      const replay = yield* runInventory(`${randomUUID()}:2:4:0`);
      const other = yield* runInterruption(replay.inventoryStartRevision);
      for (const patch of [
        { interruptionProof: { ...host.interruptionProof } },
        { interruptionProof: other.interruptionProof },
        { interruptionStartRevision: other.interruptionStartRevision },
        { interruptionStartRevision: host.inventoryStartRevision },
        { inventoryProof: { ...host.inventoryProof } },
        { inventoryProof: replay.inventoryProof },
        { catalog: { ...catalog } },
        { inventoryStartRevision: replay.inventoryStartRevision },
        { initialProjectionRevision: host.projectionRevision },
        { inventoryProductId: randomUUID() },
        { inventoryVariantId: randomUUID() },
        { knownVariantId: randomUUID() },
        { rankingProductIds: rankingProductIds.toReversed() },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        ...Object.values(catalog),
        ...rankingProductIds,
        ...Object.values(discoveryInventory),
        host.inventoryProductId,
        host.inventoryVariantId,
        host.knownVariantId,
        'interruptionProof',
        'inventoryProof',
        'lossProof',
        offlineStorefront,
      ]) {
        expect(serialized).not.toContain(value);
      }
    }),
  );

  it.effect('admits loss only for the verified A to B transition and Guest on B', () =>
    Effect.gen(function* loss() {
      const basis = yield* input();
      const host = {
        ...basis,
        ...(yield* lossAfterInventory(basis.projectionRevision)),
        artifactRef: 'h5-r09.jsonl',
        scenario: 'loss' as const,
      };
      const { initialProjectionRevision, projectionRevision } = host;
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), lossScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1708/H5-R09/d24/NATIVE_COMPOSITION',
      ]);
      expect(row).toMatchObject({
        caseCount: 12,
        configRevision: host.composition.revision,
        fixtureId: structuredCorrectness,
        projectionRevision: `before:${initialProjectionRevision}:after:${projectionRevision}`,
      });
      expect(row.observedSafeFields).toStrictEqual({
        fixtureRecordRefs: ['permitted', 'permittedVariant', 'skuLookupGrant'].map(
          (label) => `fixture:guest-czech-mug:1:${label}`,
        ),
        httpStatus: 503,
        outcomeCode: 'UNAVAILABLE',
      });
      yield* Effect.flip(admit(manifest, JSON.stringify(row), unavailableScenarioKey));
      const other = yield* input();
      yield* Effect.flip(admit(manifest, JSON.stringify(row), inventoryScenarioKey));
      const replay = yield* lossAfterInventory(other.projectionRevision);
      yield* Effect.flip(admit(manifest, JSON.stringify(row), rebuildScenarioKey));
      const guestOnA = yield* journey().machineGuest(initialProjectionRevision);
      for (const patch of [
        { lossProof: { ...host.lossProof } },
        { lossProof: replay.lossProof },
        { initialProjectionRevision: replay.initialProjectionRevision },
        { initialProjectionRevision: projectionRevision },
        { guestProof: other.guestProof, projectionRevision: other.projectionRevision },
        { guestProof: { ...host.guestProof } },
        { guestProof: guestOnA },
        {
          guestProof: guestOnA,
          initialProjectionRevision: projectionRevision,
          projectionRevision: initialProjectionRevision,
        },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
      for (const value of [
        ...Object.values(catalog),
        facts.exactSku.query,
        'lossProof',
        'guestProof',
        offlineStorefront,
      ]) {
        expect(JSON.stringify({ manifest, row })).not.toContain(value);
      }
    }),
  );

  it.effect('admits only the two audited guest reads for scope A without exposing queries or sink data', () =>
    Effect.gen(function* readAudit() {
      const basis = yield* input();
      const host = {
        ...basis,
        artifactRef: 'h6-01.jsonl',
        readAuditProof: yield* runReadAudit({ ...basis, tenants }),
        scenario: 'readAudit' as const,
        tenants,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), readAuditScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1709/H6-01/native-sinks/NATIVE_COMPOSITION',
      ]);
      const pin = { configRevision: host.composition.revision, projectionRevision: host.projectionRevision };
      const fixtureRecordRefs = ['guestTitle', 'guestSku', 'edgeRecords', 'noSearchHistory'].map(
        (label) => `fixture:guest-czech-mug:1:${label}`,
      );
      expect(manifest.basis).toMatchObject(pin);
      expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
      expect(row).toMatchObject({ ...pin, caseCount: 2, fixtureId: operationsFixture });
      expect(row.scopedFixtureRefs).toStrictEqual({
        legalEntity: operatorCompany,
        locale: 'cs-CZ',
        storefront: operatorStorefront,
        subjectClass: 'guest',
        tenant: firstTenant,
      });
      expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs });
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        ...Object.values(tenants.first),
        ...Object.values(tenants.second).flat(),
        ...Object.values(catalog),
        facts.exactSku.query,
        facts.title.query,
        offlinePassword,
        offlineMachineKey,
        cookie,
        token,
        'guestProof',
        'readAuditProof',
        'Bearer ',
        'contractDocument',
      ]) {
        expect(serialized).not.toContain(value);
      }
      for (const key of [guestScenarioKey, guestAScenarioKey, diagnosticsScenarioKey, rebuildScenarioKey]) {
        yield* Effect.flip(admit(manifest, JSON.stringify(row), key));
      }
      for (const patch of [
        { scopedFixtureRefs: { ...row.scopedFixtureRefs, tenant: secondTenant } },
        { scopedFixtureRefs: { ...row.scopedFixtureRefs, subjectClass: 'operator' } },
        { scopedFixtureRefs: { ...row.scopedFixtureRefs, locale: 'en-US' } },
        { projectionRevision: tenants.second.projectionRevision },
      ]) {
        yield* Effect.flip(admit(manifest, JSON.stringify({ ...row, ...patch }), readAuditScenarioKey));
      }
      for (const field of ['tenantId', 'legalEntityId', 'storefrontAppId', 'marketId'] as const) {
        const first = { ...tenants.first, [field]: randomUUID() };
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, tenants: { ...tenants, first } }));
      }
      for (const patch of [
        { readAuditProof: { ...host.readAuditProof } },
        { guestProof: yield* journey().machineGuest(host.projectionRevision) },
        { composition: (yield* input()).composition },
        { projectionRevision: tenants.second.projectionRevision },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
    }),
  );

  it.effect(
    'admits only scoped operator diagnostics for the two verified locale lanes without exposing sink data',
    () =>
      Effect.gen(function* diagnostics() {
        const request = { ...(yield* input()), englishProjectionRevision: `${randomUUID()}:2:4:0`, tenants };
        const host = {
          ...request,
          artifactRef: 'h6-04.jsonl',
          diagnosticsProof: yield* runDiagnostics(request),
          scenario: 'diagnostics' as const,
        };
        const { manifest, row } = yield* produceDiscoveryEvidence(host);
        const result = yield* admit(manifest, JSON.stringify(row), diagnosticsScenarioKey);
        expect(result.exitCode).toBe(0);
        expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
          'commerce/#1709/H6-04/native-sinks/NATIVE_COMPOSITION',
        ]);
        const pin = {
          configRevision: host.composition.revision,
          projectionRevision: `cs-CZ:${host.projectionRevision}:en-US:${host.englishProjectionRevision}`,
        };
        const fixtureRecordRefs = ['authorizedOperator', 'deniedOperator', 'czechLane', 'englishLane'].map(
          (label) => `fixture:guest-czech-mug:1:${label}`,
        );
        expect(manifest.basis).toMatchObject(pin);
        expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
        expect(row).toMatchObject({ ...pin, caseCount: 3, fixtureId: operationsFixture });
        expect(row.scopedFixtureRefs).toStrictEqual({
          legalEntity: operatorCompany,
          locale: 'cs-CZ',
          storefront: operatorStorefront,
          subjectClass: 'operator',
          tenant: firstTenant,
        });
        expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs });
        const serialized = JSON.stringify({ manifest, row });
        for (const value of [
          ...Object.values(tenants.first),
          ...Object.values(tenants.second).flat(),
          ...Object.values(catalog),
          facts.exactSku.query,
          facts.title.query,
          offlinePassword,
          offlineMachineKey,
          cookie,
          token,
          'diagnosticsProof',
          'Bearer ',
          'contractDocument',
        ]) {
          expect(serialized).not.toContain(value);
        }
        for (const key of [readAuditScenarioKey, rebuildScenarioKey, tenantAScenarioKey, englishLexicalScenarioKey]) {
          yield* Effect.flip(admit(manifest, JSON.stringify(row), key));
        }
        for (const patch of [
          { projectionRevision: `cs-CZ:${host.englishProjectionRevision}:en-US:${host.projectionRevision}` },
          { scopedFixtureRefs: { ...row.scopedFixtureRefs, tenant: secondTenant } },
          { scopedFixtureRefs: { ...row.scopedFixtureRefs, subjectClass: 'guest' } },
          { scopedFixtureRefs: { ...row.scopedFixtureRefs, locale: 'en-US' } },
        ]) {
          yield* Effect.flip(admit(manifest, JSON.stringify({ ...row, ...patch }), diagnosticsScenarioKey));
        }
        for (const field of ['tenantId', 'legalEntityId', 'storefrontAppId', 'marketId'] as const) {
          const first = { ...tenants.first, [field]: randomUUID() };
          yield* Effect.flip(produceDiscoveryEvidence({ ...host, tenants: { ...tenants, first } }));
        }
        for (const patch of [
          { diagnosticsProof: { ...host.diagnosticsProof } },
          {
            diagnosticsProof: yield* runDiagnostics({ ...request, englishProjectionRevision: `${randomUUID()}:2:4:0` }),
          },
          { composition: (yield* input()).composition },
          { projectionRevision: tenants.second.projectionRevision },
          { englishProjectionRevision: tenants.second.englishProjectionRevision },
          { englishProjectionRevision: host.projectionRevision },
        ]) {
          yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
        }
      }),
  );

  it.effect('admits only the operator rebuild bound to scope A and the verified loss transition', () =>
    Effect.gen(function* rebuild() {
      const basis = yield* input();
      const loss = yield* lossAfterInventory(basis.projectionRevision);
      const request = { ...basis, ...loss, tenants };
      const host = {
        ...request,
        artifactRef: 'h6-05.jsonl',
        rebuildProof: yield* runRebuild(request),
        scenario: 'rebuild' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(host);
      const result = yield* admit(manifest, JSON.stringify(row), rebuildScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1709/H6-05/operator/NATIVE_COMPOSITION',
      ]);
      const pin = {
        configRevision: host.composition.revision,
        projectionRevision: `before:${host.initialProjectionRevision}:after:${host.projectionRevision}`,
      };
      const fixtureRecordRefs = ['permitted', 'permittedVariant', 'rebuildScope', 'unauthorizedStaff'].map(
        (label) => `fixture:guest-czech-mug:1:${label}`,
      );
      expect(manifest.basis).toMatchObject(pin);
      expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
      expect(row).toMatchObject({ ...pin, caseCount: 2, fixtureId: operationsFixture });
      expect(row.scopedFixtureRefs).toStrictEqual({
        legalEntity: operatorCompany,
        locale: 'cs-CZ',
        storefront: operatorStorefront,
        subjectClass: 'operator',
        tenant: firstTenant,
      });
      expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs });
      const serialized = JSON.stringify({ manifest, row });
      for (const value of [
        ...Object.values(tenants.first),
        ...Object.values(catalog),
        facts.exactSku.query,
        offlinePassword,
        offlineMachineKey,
        cookie,
        token,
        'rebuildProof',
        'lossProof',
        'Bearer ',
      ]) {
        expect(serialized).not.toContain(value);
      }
      for (const key of [lossScenarioKey, inventoryScenarioKey, tenantAScenarioKey]) {
        yield* Effect.flip(admit(manifest, JSON.stringify(row), key));
      }
      for (const patch of [
        { boundary: 'POSTGRESQL' },
        { variant: 'd24' },
        { scopedFixtureRefs: { ...row.scopedFixtureRefs, tenant: secondTenant } },
        { scopedFixtureRefs: { ...row.scopedFixtureRefs, subjectClass: 'guest' } },
      ]) {
        yield* Effect.flip(admit(manifest, JSON.stringify({ ...row, ...patch }), rebuildScenarioKey));
      }
      for (const field of ['tenantId', 'legalEntityId', 'storefrontAppId', 'marketId'] as const) {
        const first = { ...tenants.first, [field]: randomUUID() };
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, tenants: { ...tenants, first } }));
      }
      const other = yield* input();
      const replay = yield* lossAfterInventory(other.projectionRevision);
      const independent = yield* lossAfterInventory(host.projectionRevision);
      for (const patch of [
        { rebuildProof: { ...host.rebuildProof } },
        { lossProof: independent.lossProof },
        { catalog: { ...catalog, hidden: catalog.permitted, permitted: catalog.hidden } },
        { composition: other.composition },
        { initialProjectionRevision: host.projectionRevision, projectionRevision: host.initialProjectionRevision },
        { ...replay, projectionRevision: other.projectionRevision },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
    }),
  );

  it.effect('admits recovered operator lanes only for A while B remains unverified', () =>
    Effect.gen(function* recovery() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      const projectionRevision = `a:cs-CZ:${host.recoveredRevision}:en-US:${host.recoveredEnglishRevision}:b:unverified`;
      for (const [scenario, key, suffix, locale, path, caseCount, artifactRef] of [
        ['recoveryA', recoveryAScenarioKey, 'a', 'cs-CZ', 'H6-06/operator-recovered-scope', 1, 'h6-06-a.jsonl'],
        ['recoveryB', recoveryBScenarioKey, 'b', 'en-US', 'H6-06/operator-unaffected-scope', 2, 'h6-06-b.jsonl'],
        ['restriction', restrictionScenarioKey, 'a', 'cs-CZ', 'H6-07/operator', 22, 'h6-07.jsonl'],
      ] as const) {
        const labels =
          scenario === 'restriction' ? ['endedAllow', 'currentDeny'] : ['recoveredSeller', 'unverifiedSeller'];
        const fixtureRecordRefs = [...labels, 'czechLane', 'englishLane'].map(
          (label) => `fixture:guest-czech-mug:1:${label}`,
        );
        const request = { ...host, artifactRef, scenario };
        const { manifest, row } = yield* produceDiscoveryEvidence(request);
        const result = yield* admit(manifest, JSON.stringify(row), key);
        expect(result.exitCode).toBe(0);
        expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
          `commerce/#1709/${path}/NATIVE_COMPOSITION`,
        ]);
        expect(manifest.basis.projectionRevision).toBe(projectionRevision);
        expect(manifest.fixtures[0]?.recordRefs).toEqual(fixtureRecordRefs);
        expect(row).toMatchObject({
          caseCount,
          fixtureId: operationsFixture,
          projectionRevision,
          scopedFixtureRefs: {
            legalEntity: `synthetic-le-${suffix}`,
            locale,
            storefront: `synthetic-storefront-${suffix}`,
            subjectClass: 'operator',
            tenant: `synthetic-tenant-${suffix}`,
          },
        });
        expect(row.observedSafeFields).toStrictEqual({ fixtureRecordRefs });
        const serialized = JSON.stringify({ manifest, row }).replaceAll(projectionRevision, '');
        for (const value of [
          ...Object.values(host.tenants.first),
          ...Object.values(host.tenants.second).flat(),
          ...Object.values(catalog),
          facts.exactSku.query,
          facts.title.query,
          offlinePassword,
          offlineMachineKey,
          cookie,
          token,
          ...host.limitProductIds,
          'restrictionProof',
          'lexicalProof',
          'cursorProof',
          'detailProof',
          'revocationProof',
          'productsOnlyProof',
          'recoveryProof',
          'diagnosticsProof',
          'Bearer ',
          'contractDocument',
        ]) {
          expect(serialized).not.toContain(value);
        }
        for (const wrong of [
          recoveryAScenarioKey,
          recoveryBScenarioKey,
          restrictionScenarioKey,
          rebuildScenarioKey,
          diagnosticsScenarioKey,
        ].filter((candidate) => candidate !== key)) {
          yield* Effect.flip(admit(manifest, JSON.stringify(row), wrong));
        }
        for (const patch of [
          { projectionRevision: projectionRevision.replace('b:unverified', 'b:verified') },
          { caseCount: 0 },
          { scopedFixtureRefs: { ...row.scopedFixtureRefs, tenant: suffix === 'a' ? secondTenant : firstTenant } },
          { observedSafeFields: { fixtureRecordRefs, query: facts.title.query } },
        ]) {
          yield* Effect.flip(admit(manifest, JSON.stringify({ ...row, ...patch }), key));
        }
        for (const patch of [
          ...(scenario === 'restriction'
            ? [
                { restrictionProof: { ...host.restrictionProof } },
                { lexicalProof: { ...host.lexicalProof } },
                { limitProductIds: host.limitProductIds.toReversed() },
                { cursorProof: { ...host.cursorProof } },
                { detailProof: { ...host.detailProof } },
                { revocationProof: { ...host.revocationProof } },
                { productsOnlyProof: { ...host.productsOnlyProof } },
              ]
            : []),
          { recoveryProof: { ...host.recoveryProof } },
          { diagnosticsProof: { ...host.diagnosticsProof } },
          { groupsProof: { ...host.groupsProof } },
          { configurationProof: { ...host.configurationProof } },
          { recoveredRevision: host.recoveredEnglishRevision },
          { recoveredEnglishRevision: host.recoveredRevision },
        ]) {
          yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
        }
      }
    }),
  );

  it.effect('admits H5-F05 only for fresh maximum and restored probes on the same Guest publication', () =>
    Effect.gen(function* maximum() {
      const basis = yield* input();
      const host = { ...basis, ...(yield* observations(basis)) };
      const questionsProof = yield* questionObservations(host.projectionRevision, host);
      const preactivation = yield* questionObservations(host.projectionRevision, host);
      const wrongScope = yield* questionObservations(host.projectionRevision);
      yield* Effect.flip(maximumObservation(host, questionsProof, questionsProof));
      yield* Effect.flip(maximumObservation(host, questionsProof, preactivation));
      yield* Effect.flip(maximumObservation(host, wrongScope));
      const maximumPolicyProof = yield* maximumObservation(host, questionsProof);
      const request = {
        ...host,
        artifactRef: 'h5-f05.jsonl',
        maximumPolicyProof,
        questionsProof,
        scenario: 'maximum' as const,
      };
      const { manifest, row } = yield* produceDiscoveryEvidence(request);
      const result = yield* admit(manifest, JSON.stringify(row), maximumScenarioKey);
      expect(result.exitCode).toBe(0);
      expect(result.rows.filter(({ status }) => status === 'PASS').map(searchEvidenceRowKey)).toEqual([
        'commerce/#1708/H5-F05/d24/NATIVE_COMPOSITION',
      ]);
      expect(row.caseCount).toBe(132);
      expect(row.configRevision).not.toBe(host.composition.revision);
      expect(row.projectionRevision).toBe(host.projectionRevision);
      yield* Effect.flip(admit(manifest, JSON.stringify(row), rankingScenarioKey));
      yield* Effect.flip(
        admit(manifest, JSON.stringify({ ...row, configRevision: host.composition.revision }), maximumScenarioKey),
      );
      for (const patch of [
        { maximumPolicyProof: { ...maximumPolicyProof } },
        { maximumProductIds: host.maximumProductIds.toReversed() },
        { rankingProductIds: host.rankingProductIds.toReversed() },
        { questionsProof: yield* questionObservations(host.projectionRevision) },
        { groupsProof: { ...host.groupsProof } },
        { gtinVariantId: randomUUID() },
        { dualVariantId: randomUUID() },
        { browseChild: randomUUID() },
        { axis: { ...axis, redVariantId: randomUUID() } },
        { limitProductIds: host.limitProductIds.toReversed() },
        { tenants: { ...host.tenants, first: { ...host.tenants.first, tenantId: randomUUID() } } },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...request, ...patch }));
      }
      const serialized = JSON.stringify({ manifest, row });
      for (const secret of [
        host.tenants.first.tenantId,
        ...host.limitProductIds,
        ...Object.values(catalog),
        host.gtinVariantId,
        setQuery,
        'maximumPolicyProof',
        'offline-maximum',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }),
  );

  it.effect('publishes 116 proof inputs only after checking this run’s compiled Shell and thirteen owners', () =>
    Effect.gen(function* published() {
      const basis = yield* input();
      const observed = { ...basis, ...(yield* observations(basis)) };
      const questionsProof = yield* questionObservations(basis.projectionRevision, observed);
      const host = {
        ...observed,
        gtinProof: yield* journey().packaging(basis.projectionRevision),
        maximumPolicyProof: yield* maximumObservation(observed, questionsProof),
        questionsProof,
        retailProof: yield* journey().run(basis.projectionRevision),
      };
      const writes = new Map<string, string>();
      const directory = '/run/discovery';
      const { modules, shell } = host.composition;
      const receipts = new Map([shell, ...modules].map(({ deployment: owner }) => [owner.appId, owner.buildMarker]));
      const settings = {
        D26_DISCOVERY_EVIDENCE_DIR: directory,
        GITHUB_RUN_ATTEMPT: '2',
        GITHUB_RUN_ID: '99',
        GITHUB_SHA: buildSha,
      };
      const execute = (stale: 'commit' | 'marker' | 'none') =>
        verifyDiscoveryJourney(host).pipe(
          Effect.provide([Path.layer, ConfigProvider.layer(ConfigProvider.fromUnknown(settings))]),
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              makeDirectory: () => Effect.void,
              readFileString: (name) =>
                Effect.sync(() => {
                  const owner = name.split('/').at(-3) ?? '';
                  const buildMarker =
                    stale === 'marker' && owner === 'commerce-storefront-api' ? 'mismatch' : receipts.get(owner);
                  const sourceRevision = stale === 'commit' && owner === 'shell-super-app' ? 'other' : buildSha;
                  return JSON.stringify({ deliveryUnit: { buildMarker, sourceRevision } });
                }),
              writeFileString: (name, value) =>
                Effect.sync(() => {
                  writes.set(name, value);
                }),
            }),
          ),
        );
      yield* Effect.flip(execute('commit'));
      yield* Effect.flip(execute('marker'));
      expect(writes.size).toBe(0);
      yield* execute('none');
      const expected = new Map<string, string>();
      for (const [scenario, file, artifactRef] of [
        [{ scenario: 'guest' }, 'guest-manifest.json', 'h1-01.jsonl'],
        [{ scenario: 'retail' }, 'retail-manifest.json', 'h1-02-retail.jsonl'],
        [{ scenario: 'sku' }, 'manifest.json', 'h1-03.jsonl'],
        [{ scenario: 'packaging' }, 'gtin-manifest.json', 'h1-04.jsonl'],
        [{ scenario: 'groups' }, 'groups-manifest.json', 'h1-05.jsonl'],
        [{ scenario: 'defaultGroups' }, 'default-groups-manifest.json', 'h1-06-default-groups.jsonl'],
        [{ scenario: 'productsOnly' }, 'products-only-manifest.json', 'h1-06-products-only.jsonl'],
        [{ scenario: 'detail' }, 'detail-manifest.json', 'h1-07.jsonl'],
        [{ scenario: 'foreignContext' }, 'foreign-context-manifest.json', 'h1-08.jsonl'],
        [{ scenario: 'tenantA' }, 'tenant-a-manifest.json', 'h2-01-tenant-a.jsonl'],
        [{ scenario: 'tenantB' }, 'tenant-b-manifest.json', 'h2-01-tenant-b.jsonl'],
        [{ scenario: 'guestA' }, 'guest-a-manifest.json', 'h2-02-guest-a.jsonl'],
        [{ scenario: 'guestB' }, 'guest-b-manifest.json', 'h2-02-guest-b.jsonl'],
        [{ scenario: 'hidden' }, 'hidden-manifest.json', 'h2-03.jsonl'],
        [{ scenario: 'revoked' }, 'revoked-manifest.json', 'h2-05-revoked.jsonl'],
        [{ scenario: 'localeChanged' }, 'locale-changed-manifest.json', 'h2-05-locale-changed.jsonl'],
        [{ scenario: 'privateFacts' }, 'private-facts-manifest.json', 'h2-06.jsonl'],
        [{ scenario: 'staffRefusal' }, 'staff-refusal-manifest.json', 'h2-07.jsonl'],
        [{ scenario: 'policyIsolation' }, 'policy-isolation-manifest.json', 'h2-08.jsonl'],
        [{ scenario: 'preview' }, 'preview-manifest.json', 'h2-09.jsonl'],
        [{ scenario: 'cursor' }, 'cursor-manifest.json', cursorArtifactRef],
        [{ scenario: 'normalizedSku' }, 'normalized-sku-manifest.json', 'h3-01.jsonl'],
        [{ scenario: 'attributedGtin' }, 'attributed-gtin-manifest.json', 'h3-02.jsonl'],
        [{ scenario: 'historicalSku' }, 'historical-sku-manifest.json', 'h3-03.jsonl'],
        [{ scenario: 'dualMatch' }, 'dual-match-manifest.json', 'h3-04.jsonl'],
        [{ scenario: 'facets' }, 'facets-manifest.json', 'h3-05.jsonl'],
        [{ scenario: 'subtree' }, 'subtree-manifest.json', 'h3-06.jsonl'],
        [{ scenario: 'publication' }, 'publication-manifest.json', 'h3-07.jsonl'],
        [{ scenario: 'compatibility' }, 'compatibility-manifest.json', compatibilityArtifactRef],
        [{ scenario: 'fieldset' }, 'fieldset-manifest.json', fieldsetArtifactRef],
        [{ scenario: 'czechSlots' }, 'h3-lexical-cs-manifest.json', 'h3-lexical-cs.jsonl'],
        [{ scenario: 'englishSlots' }, 'h3-lexical-en-manifest.json', 'h3-lexical-en.jsonl'],
        [{ scenario: 'blank' }, 'blank-manifest.json', 'h4-01.jsonl'],
        [{ scenario: 'invalid' }, 'invalid-manifest.json', 'h4-02.jsonl'],
        [{ scenario: 'empty' }, 'empty-manifest.json', 'h4-03.jsonl'],
        [{ scenario: 'partialOmission' }, 'partial-omission-manifest.json', 'h4-04.jsonl'],
        [{ scenario: 'allOmitted' }, 'all-omitted-manifest.json', 'h4-05.jsonl'],
        [{ scenario: 'unavailable' }, 'unavailable-manifest.json', 'h4-06.jsonl'],
        [{ scenario: 'order' }, 'order-manifest.json', 'h4-09.jsonl'],
        [{ scenario: 'inventory' }, 'inventory-manifest.json', 'h4-10.jsonl'],
        [{ scenario: 'interruption' }, 'interruption-manifest.json', 'h4-11.jsonl'],
        [{ scenario: 'retry' }, 'retry-manifest.json', 'h4-13.jsonl'],
        [{ scenario: 'relevance' }, 'relevance-manifest.json', 'h5-r01.jsonl'],
        [{ scenario: 'ranking' }, 'ranking-manifest.json', 'h5-r02.jsonl'],
        [{ scenario: 'czechLexical' }, 'czech-lexical-manifest.json', czechLexicalArtifactRef],
        [{ scenario: 'englishLexical' }, 'english-lexical-manifest.json', 'h5-r04.jsonl'],
        [{ scenario: 'safeRelevance' }, 'safe-relevance-manifest.json', 'h5-r05.jsonl'],
        [{ scenario: 'facetRelevance' }, 'facet-relevance-manifest.json', 'h5-r06.jsonl'],
        [{ scenario: 'defaultMembership' }, 'default-membership-manifest.json', 'h5-r08-default-groups.jsonl'],
        [{ scenario: 'configuredMembership' }, 'configured-membership-manifest.json', 'h5-r08-products-only.jsonl'],
        [{ scenario: 'loss' }, 'loss-manifest.json', 'h5-r09.jsonl'],
        [{ scenario: 'maximum' }, 'maximum-manifest.json', 'h5-f05.jsonl'],
        [{ scenario: 'readAudit' }, 'read-audit-manifest.json', 'h6-01.jsonl'],
        [{ scenario: 'diagnostics' }, 'diagnostics-manifest.json', 'h6-04.jsonl'],
        [{ scenario: 'rebuild' }, 'rebuild-manifest.json', 'h6-05.jsonl'],
        [{ scenario: 'recoveryA' }, 'recovery-a-manifest.json', 'h6-06-a.jsonl'],
        [{ scenario: 'recoveryB' }, 'recovery-b-manifest.json', 'h6-06-b.jsonl'],
        [{ scenario: 'restriction' }, 'restriction-manifest.json', 'h6-07.jsonl'],
      ] as const) {
        const { manifest, row } = yield* produceDiscoveryEvidence({ ...host, artifactRef, runId: '99:2', ...scenario });
        expected.set(`${directory}/${file}`, `${JSON.stringify(manifest)}\n`);
        expected.set(`${directory}/${artifactRef}`, `${JSON.stringify(row)}\n`);
      }
      expect(writes.size).toBe(116);
      expect([...writes]).toEqual([...expected]);
    }),
  );

  it.effect('without an artifact destination still checks the real answers and writes nothing', () =>
    Effect.gen(function* localRun() {
      const host = yield* input();
      const proof = yield* journey().run(host.projectionRevision);
      const gtinProof = yield* journey().packaging(host.projectionRevision);
      const groups = yield* observations(host);
      const questionsProof = yield* questionObservations(host.projectionRevision, { ...host, ...groups });
      const maximumPolicyProof = yield* maximumObservation({ ...host, ...groups }, questionsProof);
      const check = (
        guestProof = host.guestProof,
        retailProof = proof,
        configurationProof = groups.configurationProof,
        rankedVariantId = host.gtinVariantId,
      ) =>
        verifyDiscoveryJourney({
          ...host,
          ...groups,
          configurationProof,
          gtinProof,
          gtinVariantId: rankedVariantId,
          guestProof,
          maximumPolicyProof,
          questionsProof,
          retailProof,
        }).pipe(
          Effect.provide([Path.layer, ConfigProvider.layer(ConfigProvider.fromUnknown({}))]),
          Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({})),
        );
      yield* check();
      yield* Effect.flip(check(host.guestProof, proof, groups.configurationProof, randomUUID()));
      yield* Effect.flip(check({ ...host.guestProof }));
      yield* Effect.flip(check(host.guestProof, { ...proof }));
      yield* Effect.flip(check(host.guestProof, proof, { ...groups.configurationProof }));
    }),
  );

  it.effect('rejects missing execution pins and a changed owner contract before returning evidence', () =>
    Effect.gen(function* rejectedBasis() {
      const host = yield* input();
      const { composition } = host;
      const partial = yield* input(Object.entries(owners).slice(1));
      const common = yield* input(Object.entries(commonOwners));
      const missingMetric = yield* input(Object.entries(owners).filter(([owner]) => owner !== 'inventory'));
      const extra = yield* input([...Object.entries(owners), ['party-registry', 'party.registry']]);
      const modules = composition.modules.map((owner) => ({
        ...owner,
        contractDocument: `${owner.contractDocument} `,
      }));
      for (const patch of [
        { artifactRef: '' },
        { artifactRef: 'evidence.jsonl?trace=private' },
        { buildSha: 'workspace' },
        { composition: { ...composition, modules } },
        { composition: partial.composition },
        { composition: common.composition },
        { composition: missingMetric.composition },
        { composition: extra.composition },
        { projectionRevision: '' },
        { projectionRevision: randomUUID() },
        { projectionRevision: 'unexecuted' },
        { runId: '' },
      ]) {
        yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
      }
    }),
  );
});
