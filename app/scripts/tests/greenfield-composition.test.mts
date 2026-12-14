import { readFileSync } from 'node:fs';

import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, DateTime, Effect, FileSystem, Layer, Schema, Stdio } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { assert, it } from 'effect-rstest';
import { parse } from 'yaml';

import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { makeOutboxWorkerComposition } from '../../packages/core-runtime/tests/support/outbox-worker-composition.ts';
import {
  applicationCompositionRevision,
  encodeActiveApplicationCompositionSnapshot,
} from '../active-application-composition.mts';
import { saveGreenfieldProgress, verifyGreenfield } from '../greenfield-composition.mts';
import {
  DeploymentRecipes,
  MAIN_NAMESPACE,
  MAIN_PROJECT,
  SOURCE,
  inspectInventory,
  proofDocument,
} from '../greenfield-inventory.mts';
import type { Services } from '../greenfield-inventory.mts';
import { OpsShell } from '../ops/ops-shell.mts';
import { configuredInitialCutover, main, readPublishedSnapshot } from '../publish-active-application-composition.mts';
import { ZeropsPublicApiLive } from '../zerops-public-api.mts';

const account = 'a'.repeat(32);
const source = `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${MAIN_NAMESPACE}/values/active`;
const identity = { cluster: '100', database: 'main', enrolled: true, installed: true, oid: '42', user: 'admin' };
const recipes = Schema.decodeUnknownSync(DeploymentRecipes)(
  parse(readFileSync(new URL('../../zerops.yaml', import.meta.url), 'utf-8')),
);
const names = [
  'db18',
  ...recipes.zerops
    .filter(({ setup }) => setup !== 'cloudflared' && !setup.endsWith('-worker'))
    .map(({ setup }) => setup.replaceAll('-', '')),
];
const env = [
  `${SOURCE}=${source}`,
  'ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN=masked',
  ...names.map((name) => `${name}_zeropsSubdomainString=https://${name}-1e7a-\${port}.prg1.zerops.app`),
].join('\n');
const deployment = (buildMarker: string) => {
  const original = makeOutboxWorkerComposition([{ appId: 'catalog', buildMarker, moduleId: 'catalog.products' }]);
  const modules = original.modules.map((module) => ({
    ...module,
    backend: { baseUrl: 'https://catalog-1e7a-4105.prg1.zerops.app/', transport: 'node-http' as const },
  }));
  const composition = { ...original, modules };
  return { ...composition, revision: applicationCompositionRevision(composition) };
};
const baseline = deployment('previous');
const target = deployment('next');
const pointer = (composition: typeof target) => {
  const observedAt = DateTime.makeUnsafe('2026-10-02T16:00:00.000Z');
  return encodeActiveApplicationCompositionSnapshot({
    composition,
    observedAt,
    validUntil: DateTime.add(observedAt, { hours: 1 }),
  });
};
const run = '123';
const sha = '1'.repeat(40);
const config = (file: string, changes: Record<string, string> = {}) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      CLOUDFLARE_ACCOUNT_ID: account,
      CLOUDFLARE_API_TOKEN: 'test',
      DATABASE_ADMIN_URL: 'postgresql://admin:admin@db18:5432/main',
      DATABASE_URL: 'postgresql://ontos_runtime:runtime@db18:5432/main',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REPOSITORY: 'TechsioCZ/ontos',
      GITHUB_RUN_ID: run,
      GITHUB_SHA: sha,
      ONTOS_GREENFIELD_PROOF_FILE: file,
      [SOURCE]: source,
      ZEROPS_PROJECT_ID: MAIN_PROJECT,
      ZEROPS_TOKEN: 'test',
      ...changes,
    }),
  );

interface FixtureState {
  authority: string | null;
  freezeWrites: number;
  frozen: boolean;
  pointer: string | undefined;
  progress: string | null;
  writes: number;
}

const fixture = (previous: typeof baseline | null, changedPort = false) =>
  Effect.gen(function* enrolledInstallation() {
    const fs = yield* FileSystem.FileSystem;
    const file = `${yield* fs.makeTempDirectoryScoped()}/proof.json`;
    const list = names.map(
      (name, i) =>
        ({
          id: String(i).padStart(22, '0'),
          isSystem: false as const,
          name,
          projectId: MAIN_PROJECT,
          status: ['db18', 'shellsuperapp', 'catalog', 'spicedb', 'outboxworkerhost'].includes(name)
            ? 'ACTIVE'
            : 'READY_TO_DEPLOY',
          subdomainAccess: false,
          userData: [],
        }) satisfies (typeof Services.Type)['list'][number],
    );
    const migrator = list.find((s) => s.name === 'migrator');
    assert.isDefined(migrator);
    migrator.status = 'STOPPED';
    const inventory = { list, total: list.length };
    const services = inspectInventory({ env, fresh: false, inventory, recipes, source });
    assert.isDefined(services);
    const proof = proofDocument(
      identity,
      source,
      services.map((service) =>
        changedPort && service.name === 'communications'
          ? { ...service, origin: 'https://communications-1e7a-6000.prg1.zerops.app/' }
          : service,
      ),
    );
    const revision = previous?.revision ?? null;
    const state: FixtureState = {
      authority: revision,
      freezeWrites: 0,
      frozen: false,
      pointer: previous ? yield* pointer(previous) : undefined,
      progress: null,
      writes: 0,
    };
    const executor = yield* makeTestDatabase((statement, params) =>
      Effect.sync(() => {
        if (statement.includes('pg_control_system')) {
          return [identity];
        }
        if (statement.includes('select authority_key')) {
          return state.authority === null ? [] : [{ key: 'active', revision: state.authority }];
        }
        if (statement.includes('from public.ontos_greenfield_installation')) {
          return [
            {
              ...proof,
              pendingRun: state.frozen ? run : null,
              pendingSha: state.frozen ? sha : null,
              pendingTarget: state.frozen ? target.revision : null,
              progress: state.progress,
              revision,
            },
          ];
        }
        if (statement.includes('set progress=')) {
          const [encoded, ...guard] = params;
          assert.deepStrictEqual(guard, [proof.digest, revision, state.progress]);
          state.progress = Schema.decodeUnknownSync(Schema.String)(encoded);
          return [{ singleton: true }];
        }
        if (statement.includes('set pending_run=')) {
          assert.deepStrictEqual(params, [run, sha, target.revision, run, proof.digest, revision]);
          state.freezeWrites += 1;
          state.frozen = true;
          return [{ singleton: true }];
        }
        if (statement.includes('set revision=')) {
          assert.deepStrictEqual(params, [target.revision, run, sha, target.revision, proof.digest, revision]);
          state.writes += 1;
          return [{ singleton: true }];
        }
        return [];
      }),
    );
    const client = HttpClient.make((request, url) => {
      const result = state.pointer === undefined ? [] : [{ name: 'active' }];
      const answer = () => {
        if (url.href === source) {
          return state.pointer === undefined ? new Response(null, { status: 404 }) : new Response(state.pointer);
        }
        if (url.pathname.endsWith('/keys')) {
          return Response.json({ errors: [], result, result_info: { count: result.length }, success: true });
        }
        if (url.pathname.endsWith(MAIN_NAMESPACE)) {
          return Response.json({ errors: [], result: { id: MAIN_NAMESPACE }, success: true });
        }
        if (url.pathname.endsWith('/service-stack')) {
          return Response.json(inventory);
        }
        if (url.pathname.endsWith('/env-file')) {
          return Response.json({
            envFile:
              url.searchParams.get('name') === 'db18'
                ? 'hostname=db18\nport=5432\nsuperUser=admin\nsuperUserPassword=admin\npassword=runtime\ndbName=main'
                : env,
          });
        }
        return Response.json({
          id: MAIN_PROJECT,
          name: 'OntOS - PROD',
          status: 'ACTIVE',
          tagList: ['main-autodeploy'],
        });
      };
      return Effect.succeed(HttpClientResponse.fromWeb(request, answer()));
    });
    const http = Layer.succeed(HttpClient.HttpClient, client);
    const live = Layer.mergeAll(
      Layer.succeed(CoreDatabase, { executor }),
      http,
      ZeropsPublicApiLive.pipe(Layer.provide(http)),
    );
    const layer = (changes?: Record<string, string>) => Layer.merge(live, config(file, changes));
    const check = { environment: 'production', file };
    const prove = verifyGreenfield({ ...check, issue: true }, readPublishedSnapshot);
    const publication = { baselineRevision: revision, target };
    const provider = verifyGreenfield(
      { ...check, publication: { ...publication, phase: 'provider' } },
      readPublishedSnapshot,
    );
    return { check, executor, file, layer, list, proof, prove, provider, publication, state };
  });

it.effect(
  'schedule recovers the enrolled proof despite checkout drift, but push preflight rejects the changed origin',
  () =>
    Effect.gen(function* renewal() {
      const f = yield* fixture(baseline, true);
      const schedule = f.layer({ GITHUB_EVENT_NAME: 'schedule' });
      yield* f.prove.pipe(Effect.provide(schedule));
      const fs = yield* FileSystem.FileSystem;
      assert.strictEqual(yield* fs.readFileString(f.file), f.proof.document);
      yield* verifyGreenfield(
        { ...f.check, publication: { baselineRevision: baseline.revision, phase: 'provider', target: baseline } },
        readPublishedSnapshot,
      ).pipe(Effect.provide(schedule));
      yield* f.prove.pipe(Effect.provide(f.layer()), Effect.flip);
      const slot = f.list.find((s) => s.name === 'catalog');
      assert.isDefined(slot);
      slot.status = 'STOPPED';
      yield* f.prove.pipe(Effect.provide(schedule), Effect.flip);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('restore an interrupted first installation only for the witnessed push before any cutover', () =>
  Effect.gen(function* restorePartial() {
    const f = yield* fixture(null);
    const fs = yield* FileSystem.FileSystem;
    yield* f.prove.pipe(Effect.provide(f.layer()));
    const encoded = JSON.stringify({ ...f.publication, files: { 'install-spicedb': {} }, run, sha });
    const save = saveGreenfieldProgress(f.file, encoded);
    yield* save.pipe(Effect.provide(f.layer({ GITHUB_RUN_ID: '124' })), Effect.flip);
    assert.isNull(f.state.progress);
    yield* save.pipe(Effect.provide(f.layer()));
    yield* fs.remove(f.file);
    yield* f.prove.pipe(Effect.provide(f.layer()));
    assert.strictEqual(yield* fs.readFileString(`${f.file}.resume`), encoded);
    assert.strictEqual(f.state.freezeWrites, 0);
    assert.strictEqual(f.state.writes, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

for (const previous of [null, baseline]) {
  it.effect(
    `only the frozen push can resume a rolled-back ${previous ? 'replacement' : 'first publication'} at proof issuance`,
    () =>
      Effect.gen(function* restoreCheckpoint() {
        const f = yield* fixture(previous);
        const { state } = f;
        const fs = yield* FileSystem.FileSystem;
        const resume = `${f.file}.resume`;
        const checkpoint = {
          run,
          sha,
          ...f.publication,
          files: { 'shell-super-app.receipt': { stage: 'node-backend-deployed' } },
        };
        const unrelated = deployment('unrelated');
        // A fresh runner sees KV at T, but the rolled-back authority and binding still name B.
        state.pointer = yield* pointer(target);
        state.frozen = true;
        const reject = (changes?: Record<string, string>) =>
          Effect.gen(function* rejectRecovery() {
            yield* f.prove.pipe(Effect.provide(f.layer(changes)), Effect.flip);
            assert.isFalse(yield* fs.exists(resume));
          });
        yield* reject();
        for (const change of [
          { files: { 'catalog.receipt': { stage: 'node-backend-deployed' } } },
          { run: '124' },
          { sha: '2'.repeat(40) },
          { baselineRevision: unrelated.revision },
          { target: unrelated },
          { target: { ...unrelated, revision: target.revision } },
        ]) {
          state.progress = JSON.stringify({ ...checkpoint, ...change });
          yield* reject();
        }
        const persisted = JSON.stringify(checkpoint);
        state.progress = persisted;
        yield* reject({ GITHUB_RUN_ID: '124' });
        yield* reject({ GITHUB_SHA: '2'.repeat(40) });
        yield* reject({ GITHUB_EVENT_NAME: 'schedule' });
        state.pointer = yield* pointer(unrelated);
        yield* reject();
        state.pointer = yield* pointer(target);
        state.frozen = false;
        yield* reject();
        state.frozen = true;
        yield* f.prove.pipe(Effect.provide(f.layer()));
        assert.strictEqual(yield* fs.readFileString(f.file), f.proof.document);
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(resume)), JSON.parse(persisted));
        assert.strictEqual(state.freezeWrites, 0);
        assert.strictEqual(state.writes, 0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    `only the same push can finish a rolled-back ${previous ? 'replacement' : 'first publication'} with KV already at T`,
    () =>
      Effect.gen(function* recover() {
        const f = yield* fixture(previous);
        const { executor, layer, publication, state } = f;
        const cutover = configuredInitialCutover('production', publication);
        yield* f.prove.pipe(Effect.provide(layer()));
        const original = state.pointer;
        const published = yield* pointer(target);
        state.pointer = published;
        yield* cutover.pipe(Effect.provide(layer()), Effect.flip);
        assert.isFalse(state.frozen);
        state.pointer = original;
        yield* cutover.pipe(Effect.provide(layer()));
        assert.isTrue(state.frozen);
        state.authority = target.revision;
        yield* executor
          .transaction(() =>
            f.provider.pipe(
              Effect.andThen(
                Effect.sync(() => {
                  state.pointer = published;
                }),
              ),
              Effect.andThen(Effect.fail('rollback')),
            ),
          )
          .pipe(Effect.provide(layer()), Effect.flip);
        assert.strictEqual(state.writes, 1);
        state.authority = publication.baselineRevision;
        for (const change of [
          { GITHUB_EVENT_NAME: 'schedule' },
          { GITHUB_RUN_ID: '124' },
          { GITHUB_SHA: '2'.repeat(40) },
        ]) {
          yield* cutover.pipe(Effect.provide(layer(change)), Effect.flip);
        }
        yield* f.prove.pipe(Effect.provide(layer({ GITHUB_EVENT_NAME: 'schedule' })), Effect.flip);
        yield* configuredInitialCutover('production', { ...publication, baselineRevision: '3'.repeat(64) }).pipe(
          Effect.provide(layer()),
          Effect.flip,
        );
        const unrelated = deployment('unrelated');
        state.pointer = yield* pointer(unrelated);
        yield* cutover.pipe(Effect.provide(layer()), Effect.flip);
        yield* configuredInitialCutover('production', { ...publication, target: unrelated }).pipe(
          Effect.provide(layer()),
          Effect.flip,
        );
        state.pointer = yield* pointer({ ...unrelated, revision: target.revision });
        yield* cutover.pipe(Effect.provide(layer()), Effect.flip);
        state.pointer = published;
        yield* cutover.pipe(Effect.provide(layer()));
        state.authority = target.revision;
        yield* executor.transaction(() => f.provider).pipe(Effect.provide(layer()));
        assert.strictEqual(state.writes, 2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
}

it.effect('generic migrate refuses MAIN before reading an intent or deploying an unwitnessed migrator', () =>
  Effect.gen(function* refuseMain() {
    for (const project of [MAIN_PROJECT, 'other']) {
      const args = [
        'migrate',
        '--environment',
        'production',
        '--project-id',
        project,
        '--service-id',
        'unused',
        '--version-name',
        'unused',
        '--zerops-yaml-path',
        'unused',
      ];
      const error = yield* main.pipe(
        Effect.provide(
          Layer.mergeAll(
            Stdio.layerTest({ args: Effect.succeed(args) }),
            Reactivity.layer,
            Layer.succeed(OpsShell, { run: () => Effect.die('unexpected command') }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die('unexpected request')),
            ),
            project === MAIN_PROJECT
              ? ConfigProvider.layer(ConfigProvider.fromUnknown({}))
              : config('/runner/proof.json'),
          ),
        ),
        Effect.flip,
      );
      assert.match(String(error), /witnessed zerops-main-install/u);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
