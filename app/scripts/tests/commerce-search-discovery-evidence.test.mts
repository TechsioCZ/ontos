import { randomUUID } from 'node:crypto';

import { ONTOS_SHELL_CONTRIBUTION_ABI } from '@app/core-runtime';
import {
  compositionFixtureContentDigest,
  makeModuleContractFixture,
  makePublishedApplicationCompositionSnapshotFixture,
} from '@app/core-runtime/testing/module-contract';
import { ConfigProvider, Effect, FileSystem, Path } from 'effect';
import { ChildProcessSpawner } from 'effect/process';
import { TestConsole } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  discoveryScenarioKey,
  produceDiscoveryEvidence,
  verifyDiscoveryJourney,
} from '../integration/support/commerce-search-discovery-evidence.mts';
import { discoveryExpectedFacts } from '../integration/support/commerce-search-discovery-expected.mts';
import { runSearchAcceptance } from '../search-acceptance.mts';
import { searchEvidenceRowKey } from '../search-evidence/schema.mts';

const owners = {
  assortment: 'commerce.assortment',
  catalog: 'commerce.catalog',
  'commerce-customer-context': 'commerce.customer-context',
  'commerce-market-catalog': 'commerce.market-catalog',
  'commerce-search': 'commerce.search',
  'commerce-storefront-api': 'commerce.storefront-api',
  'storefront-registry': 'commerce.storefront-registry',
};
const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const catalog = {
  hidden: randomUUID(),
  hiddenVariant: randomUUID(),
  permitted: randomUUID(),
  permittedVariant: randomUUID(),
};
const title = {
  matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
  name: facts.intent.permittedTitle,
  productId: catalog.permitted,
};
const exactSku = {
  ...title,
  exactTarget: { kind: 'variant', variantId: catalog.permittedVariant },
  matches: [{ code: 'SKU', historical: false, kind: 'code' }],
};
const answer = (item: typeof exactSku | typeof title) => ({
  body: JSON.stringify({ items: [item], sort: 'RELEVANCE', state: 'results' }),
  status: 200,
});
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
  return {
    artifactRef: 'artifacts/native/h1-03.jsonl',
    buildSha,
    catalog,
    composition,
    exactSku: answer(exactSku),
    projectionRevision: `${randomUUID()}:2:4:0`,
    runId: randomUUID(),
    title: answer(title),
  };
});

// Exercise the real CLI proof reader and selection without writing an artifact or running a suite.
const manifestFile = 'manifest.json';
const admit = (manifest: Effect.Success<ReturnType<typeof produceDiscoveryEvidence>>['manifest'], row: string) =>
  runSearchAcceptance({
    benchmark: false,
    commerce: false,
    dryRun: false,
    evidence: 'evidence.jsonl',
    integration: false,
    manifest: manifestFile,
    native: true,
    proof: true,
    scenario: discoveryScenarioKey,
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

describe('H1-03 native D24 scenario evidence', () => {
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

  it.effect(
    'requires both live answers and exact independent identities, not an exit code or successful HTTP alone',
    () =>
      Effect.gen(function* rejectedAnswers() {
        const host = yield* input();
        for (const patch of [
          { exactSku: { body: 'private trace', status: 200 } },
          { title: { ...host.title, status: 503 } },
          { title: host.exactSku },
          { exactSku: answer({ ...exactSku, productId: catalog.hidden }) },
          { exactSku: answer({ ...exactSku, exactTarget: { kind: 'variant', variantId: catalog.hiddenVariant } }) },
          { catalog: { ...catalog, hiddenVariant: catalog.permitted } },
        ]) {
          const failure = yield* Effect.flip(produceDiscoveryEvidence({ ...host, ...patch }));
          expect(String(failure)).not.toContain('private trace');
          expect(String(failure)).not.toContain(catalog.hidden);
        }
      }),
  );

  it.effect('publishes the two proof inputs only after checking this run’s compiled Shell and seven owners', () =>
    Effect.gen(function* published() {
      const host = yield* input();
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
      const { manifest, row } = yield* produceDiscoveryEvidence({ ...host, artifactRef: 'h1-03.jsonl', runId: '99:2' });
      expect(writes).toEqual(
        new Map([
          [`${directory}/manifest.json`, `${JSON.stringify(manifest)}\n`],
          [`${directory}/h1-03.jsonl`, `${JSON.stringify(row)}\n`],
        ]),
      );
    }),
  );

  it.effect('without an artifact destination still checks the real answers and writes nothing', () =>
    Effect.gen(function* localRun() {
      const host = yield* input();
      const check = (body: string) =>
        verifyDiscoveryJourney({ ...host, title: { body, status: 200 } }).pipe(
          Effect.provide([Path.layer, ConfigProvider.layer(ConfigProvider.fromUnknown({}))]),
          Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({})),
        );
      yield* check(host.title.body);
      yield* Effect.flip(check(host.exactSku.body));
    }),
  );

  it.effect('rejects missing execution pins and a changed owner contract before returning evidence', () =>
    Effect.gen(function* rejectedBasis() {
      const host = yield* input();
      const { composition } = host;
      const partial = yield* input(Object.entries(owners).slice(1));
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
