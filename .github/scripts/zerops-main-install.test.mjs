import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  assertInventory,
  assertMigration,
  assertReceipt,
  installationOrder,
  internalRecipe,
  restoredInputs,
  pushArgs,
} from './zerops-main-install-contract.mjs';
import {
  assertOwnerSession,
  lockWitness,
  ownerStatements,
  ownHolderQuery,
  pinnedExecutor,
} from './zerops-main-install-lock.mjs';

const sha = 'a'.repeat(40);
const projectId = 'P'.repeat(22);
const plan = {
  sha,
  setups: ['migrator', 'spicedb', 'party-registry', 'unselected', 'catalog', 'outbox-worker-host', 'shellsuperapp'],
  units: [
    { id: 'catalog', path: 'verticals/catalog', setup: 'catalog' },
    { id: 'party-registry', path: 'verticals/party-registry', setup: 'party-registry' },
    { id: 'shell-super-app', path: 'apps/shell-super-app', setup: 'shellsuperapp' },
  ],
};
const services = Object.fromEntries(plan.setups.map((setup, index) => [setup, String(index).repeat(22)]));
const placement = {
  sha,
  projectId,
  services,
  targets: plan.units.map(({ setup }) => ({ setup, serviceId: services[setup], baseUrl: `https://${setup}.invalid/` })),
};
const identity = { sha, projectId, baselineRevision: null, targetRevision: 'b'.repeat(64) };
const migrator = {
  nativeVersion: { projectId, id: 'V'.repeat(22), serviceStackId: services.migrator, sequence: 1, status: 'ACTIVE' },
  sourceEvidence: { kind: 'witnessed-clean-git-push', sourceRevision: sha },
};
const holder = { cluster: '123', db: '345', pid: 89, started: '100.000123', admin: 'admin', database: 'main' };
const target = {
  systemIdentifier: '123',
  databaseOid: '345',
  databaseKind: 'primary',
  user: 'admin',
  database: 'main',
  host: 'db.invalid',
  port: 5432,
};

test('use topology order, not asset upload order, and never install an unselected provider', () => {
  assert.deepEqual(installationOrder(plan, placement), [
    'migrator',
    'spicedb',
    'party-registry',
    'catalog',
    'outbox-worker-host',
    'shellsuperapp',
  ]);
  assert.throws(() => installationOrder(plan, { ...placement, sha: 'b'.repeat(40) }));
  assert.throws(() => installationOrder(plan, { ...placement, services: { ...services, catalog: services.migrator } }));
  assert.throws(() => installationOrder(plan, { ...placement, services: { ...services, catalog: 'Q'.repeat(22) } }));
  assert.throws(() => pushArgs(placement, 'shellsuperapp', 'production.yaml'));
  assert.deepEqual(pushArgs(placement, 'migrator', 'production.yaml'), [
    'push',
    '--working-dir',
    '.',
    '--zerops-yaml-path',
    'production.yaml',
    '--workspace-state',
    'clean',
    '--deploy-git-folder',
    '--project-id',
    projectId,
    '--service-id',
    services.migrator,
    '--setup',
    'migrator',
    '--version-name',
    sha,
  ]);
});

test('bootstrap rejects a pre-existing runtime, replacement permits only selected runtimes; never start the old migrator', () => {
  const list = plan.setups.map((setup) => ({
    id: services[setup],
    projectId,
    name: setup.replaceAll('-', ''),
    status: 'READY_TO_DEPLOY',
  }));
  const check = (fresh, installing) => assertInventory(plan, placement, placement, list, fresh, installing);
  check(true);
  list[0].status = 'STOPPED';
  check(true);
  list[3].status = 'STOPPED';
  assert.throws(() => check(true));
  check(false);
  list[2].status = 'STOPPED';
  check(false);
  list[3].status = 'READY_TO_DEPLOY';
  assert.throws(() => check(true));
  list[2].status = 'ACTIVE';
  assert.throws(() => check(true));
  assert.throws(() => check(true, {}));
  check(false);
  list[3].status = 'STOPPED';
  assert.throws(() => check(true, {}));
  check(false);
  list[3].status = 'ACTIVE';
  assert.throws(() => check(false));
  list[3].status = 'STARTING';
  assert.throws(() => check(false));
  list[3].status = 'READY_TO_DEPLOY';
  for (const index of [1, 5, 6]) {
    list[index].status = 'STOPPED';
    assert.throws(() => check(false));
    list[index].status = 'READY_TO_DEPLOY';
  }
  list[0].status = 'ACTIVE';
  assert.throws(() => check(false));
});

test('a lost first runner can resume only a verified ordered prefix, never an unknown executable', () => {
  const list = plan.setups.map((setup) => ({
    id: services[setup],
    projectId,
    name: setup.replaceAll('-', ''),
    status: 'READY_TO_DEPLOY',
  }));
  const receipt = (setup) => ({
    ...migrator,
    nativeVersion: { ...migrator.nativeVersion, serviceStackId: services[setup] },
  });
  const files = {
    migration: { ...identity, mode: 'migrate', migrator },
    baseline: null,
    candidate: { baseline: { revision: null } },
    selection: {},
    'install-spicedb': receipt('spicedb'),
    ...Object.fromEntries(plan.units.map((unit) => [`${unit.id}.assets`, {}])),
  };
  const progress = { files, run: '42', sha, baselineRevision: null, target: { revision: identity.targetRevision } };
  const restore = () => restoredInputs(progress, plan, placement, '42');
  const check = () => assertInventory(plan, placement, placement, list, true, restore().witnessed);
  list[0].status = 'STOPPED';
  assert.throws(check);
  Object.assign(list[1], { status: 'ACTIVE', activeAppVersion: { id: 'V'.repeat(22) } });
  check();
  assert.deepEqual(restore().documents['expected-composition'], progress.target);
  list[1].activeAppVersion.id = 'W'.repeat(22);
  assert.throws(check);
  list[1].activeAppVersion.id = 'V'.repeat(22);
  list[3].status = 'ACTIVE';
  assert.throws(check);
  list[3].status = 'READY_TO_DEPLOY';
  assert.throws(() => restoredInputs(progress, plan, placement, '43'));
  for (const extra of [
    { '../env': {} },
    { 'catalog.receipt': receipt('catalog') },
    { 'install-spicedb': receipt('migrator') },
    { baseline: { composition: { revision: 'c'.repeat(64) } } },
  ]) {
    assert.throws(() => restoredInputs({ ...progress, files: { ...files, ...extra } }, plan, placement, '42'));
  }
  for (const [index, name] of [
    [2, 'party-registry.receipt'],
    [4, 'catalog.receipt'],
    [5, 'install-outbox-worker-host'],
    [6, 'shell-super-app.receipt'],
  ]) {
    Object.assign(list[index], { status: 'ACTIVE', activeAppVersion: { id: 'V'.repeat(22) } });
    assert.throws(check);
    files[name] = receipt(plan.setups[index]);
    check();
  }
});

test('a requested version, stale source, other service, or changed baseline/target never authorizes service replacement', () => {
  const record = { ...identity, mode: 'migrate', migrator };
  assertMigration(record, identity, placement);
  assertMigration({ ...record, mode: 'verify-only' }, identity, placement);
  assert.throws(() => assertReceipt({ ...migrator, sourceEvidence: undefined }, placement, 'migrator'));
  assert.throws(() => assertReceipt(migrator, placement, 'spicedb'));
  assert.throws(() => assertReceipt(migrator, { ...placement, sha: 'c'.repeat(40) }, 'migrator'));
  for (const change of [
    { baselineRevision: 'e'.repeat(64) },
    { targetRevision: 'd'.repeat(64) },
    { projectId: 'X'.repeat(22) },
  ]) {
    assert.throws(() => assertMigration({ ...record, ...change }, identity, placement));
  }
  assert.throws(() => assertMigration({ ...identity, mode: 'none' }, identity, placement));
  const existing = { ...identity, baselineRevision: 'd'.repeat(64) };
  assertMigration({ ...existing, mode: 'none' }, existing, placement);
});

test('only the original primary publication session can admit owner DDL', () => {
  const witness = lockWitness([holder]);
  assertOwnerSession([holder], witness, [target]);
  assert.throws(() => assertOwnerSession([], witness, [target]));
  assert.throws(() => assertOwnerSession([{ ...holder, pid: 90 }], witness, [target]));
  for (const change of [
    { databaseKind: 'portal-auth' },
    { user: 'other' },
    { databaseOid: '346' },
    { systemIdentifier: '4' },
  ]) {
    assert.throws(() => assertOwnerSession([holder], witness, [{ ...target, ...change }]));
  }
});

test('the provider checks the live lock session and cannot run owner DDL, even after a delayed start', () => {
  const witness = lockWitness([holder]);
  assert.throws(() => lockWitness([]));
  assert.throws(() => lockWitness([holder, holder]));
  for (const change of [{ db: '99' }, { cluster: '99' }, { pid: 97 }, { started: '101.000000' }]) {
    assert.notEqual(lockWitness([{ ...holder, ...change }]), witness);
  }
  const recipe = {
    setup: 'migrator',
    build: { buildCommands: ['install'] },
    run: {
      envVariables: { ONTOS_MIGRATION_VERIFY_ONLY: 'true' },
      start: `sh -c 'cd app && PATH="$PWD/.zerops/node/bin:$PATH" exec node scripts/run-zerops-migrator.mjs'`,
    },
  };
  const copy = internalRecipe([recipe], 'migrator', sha, witness);
  assert.equal(copy.build.buildCommands[0], `test "$(git rev-parse HEAD)" = '${sha}'`);
  assert.equal(
    copy.run.start,
    `sh -c 'cd app && .zerops/node/bin/node scripts/zerops-main-install-lock.mjs ${witness} && PATH="$PWD/.zerops/node/bin:$PATH" exec node scripts/run-zerops-migrator.mjs --verify-only'`,
  );
  assert.equal(copy.run.envVariables.ONTOS_MIGRATION_VERIFY_ONLY, 'true');
  assert.deepEqual(recipe.build.buildCommands, ['install']);
  assert.throws(() => internalRecipe([recipe], 'migrator', sha));
  assert.throws(() => internalRecipe([recipe, recipe], 'migrator', sha, witness));
  recipe.run.envVariables.ONTOS_MIGRATION_VERIFY_ONLY = 'false';
  assert.throws(() => internalRecipe([recipe], 'migrator', sha, witness));
});

// The workflow's app installation supplies the real Effect runtime and native publisher imports.
const require = createRequire(new URL('../../app/package.json', import.meta.url));
test(
  'preserve PostgreSQL statement boundaries without granting SQL control of the transaction',
  { skip: !process.env.MAIN_PLAN },
  async () => {
    const block = `DO $$ BEGIN PERFORM 'ž;'; END $$`;
    assert.deepEqual(await ownerStatements([`SELECT 'ř;'; ${block}; SELECT 3`, '-- trailing comment', 'SELECT 4']), [
      `SELECT 'ř;'`,
      block,
      'SELECT 3',
      'SELECT 4',
    ]);
    await assert.rejects(ownerStatements(['SELECT 1; COMMIT; SELECT 2']), /transaction/);
  },
);
test(
  'native lock, Drizzle SQL, journal and commit share one non-replaceable lease',
  { skip: !process.env.MAIN_PLAN },
  async () => {
    const { Effect, Exit } = require('effect');
    const { Reactivity } = require('effect/reactivity');
    const { NodeServices } = require('@effect/platform-node');
    const { CoreDatabase } = await import('../../app/packages/core-runtime/src/db/client.ts');
    const { withApplicationCompositionPublicationLock } =
      await import('../../app/scripts/application-composition-authority-publication.mts');
    const { loadRecoveryFixtureStream } =
      await import('../../app/scripts/integration/fixtures/scoped-migration-recovery/lost-ack-wrapper.mts');
    const { migrateOwner } = await import('./zerops-main-install.mjs');
    const stream = await Effect.runPromise(loadRecoveryFixtureStream().pipe(Effect.provide(NodeServices.layer)));
    for (const scenario of ['commit', 'lost before DDL', 'lost during DDL', 'rolled back']) {
      const calls = [];
      let reservations = 0;
      const control = (sql) =>
        Effect.sync(() => {
          calls.push(sql);
          return [[true]];
        });
      const connection = {
        executeValues: control,
        executeUnprepared: control,
        execute: (sql) =>
          Effect.sync(() => {
            if (sql !== ownHolderQuery) return [];
            calls.push('check holder');
            return scenario === 'lost before DDL' ? [] : [holder];
          }),
        executeRaw: (sql, params) =>
          Effect.suspend(() => {
            calls.push(sql);
            if (sql.startsWith('ALTER TABLE') && scenario === 'lost during DDL') return Effect.fail('session closed');
            if (sql.startsWith('insert into "drizzle"')) {
              assert.equal(params[0], stream.migrations[0].hash);
              assert.equal(params[2], stream.migrations[0].name);
            }
            return Effect.succeed({ command: scenario === 'rolled back' ? 'ROLLBACK' : 'COMMIT', rows: [] });
          }),
      };
      const pool = {
        reserve: Effect.sync(() => {
          reservations++;
          return connection;
        }),
      };
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const executor = yield* pinnedExecutor(pool, {});
          yield* withApplicationCompositionPublicationLock(
            migrateOwner(executor, stream, [target], lockWitness([holder])),
          ).pipe(Effect.provideService(CoreDatabase, { executor }));
        }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
      );
      assert.equal(reservations, 1);
      assert.match(calls[0], /pg_advisory_lock/);
      assert.deepEqual(calls.slice(1, 3), ['BEGIN', 'check holder']);
      assert.match(calls.at(-1), /pg_advisory_unlock/);
      assert.equal(Exit.isSuccess(exit), scenario === 'commit', scenario);
      const journal = calls.findIndex((sql) => sql.startsWith('insert into "drizzle"'));
      if (scenario.startsWith('lost')) {
        assert.equal(journal, -1);
        assert.equal(calls.includes('COMMIT'), false);
        assert.equal(calls.at(-2), 'ROLLBACK');
        assert.equal(
          calls.some((sql) => sql.startsWith('CREATE TABLE')),
          scenario === 'lost during DDL',
        );
      } else {
        const ddl = calls.findIndex((sql) => sql.startsWith('ALTER TABLE'));
        assert.ok(ddl > 2 && journal > ddl && calls.indexOf('COMMIT') > journal);
      }
    }
  },
);

test(
  'native reconciliation requires verified durable evidence and preserves failed attempts',
  { skip: !process.env.MAIN_PLAN },
  async () => {
    const { Effect, Exit } = require('effect');
    const { attemptOwner } = await import('./zerops-main-install.mjs');
    const entry = { name: '20261001000000_first', hash: '1'.repeat(64) };
    const before = {
      ownerId: 'example',
      catalogFingerprint: '2'.repeat(64),
      journalName: '__drizzle_migrations_example',
      entries: [],
      journalExists: false,
      schemasPresent: [],
      schemaEvidence: 'absent',
    };
    const attempted = { ownerId: before.ownerId, before, pendingMigrations: [entry] };
    const committed = {
      ...before,
      catalogFingerprint: '3'.repeat(64),
      journalExists: true,
      entries: [entry],
      schemasPresent: ['example'],
      schemaEvidence: 'observed-journal',
    };
    for (const [observation, operation, verify, success, verified] of [
      [committed, Effect.void, Effect.void, true, true],
      [before, Effect.void, Effect.void, false, false],
      [{ ...committed, schemasPresent: [] }, Effect.void, Effect.void, false, false],
      [{ ...committed, entries: [{ ...entry, hash: '4'.repeat(64) }] }, Effect.void, Effect.void, false, false],
      [committed, Effect.void, Effect.fail('verifier failed'), false, true],
      [committed, Effect.fail('lost acknowledgement'), Effect.void, false, true],
      [committed, Effect.interrupt, Effect.void, false, true],
    ]) {
      const events = [];
      const observe = Effect.sync(() => {
        events.push('observe');
        return { nativeTargets: [target], observations: [observation] };
      });
      const verifyCommitted = Effect.sync(() => events.push('verify')).pipe(Effect.andThen(verify));
      const exit = await Effect.runPromiseExit(attemptOwner(operation, attempted, [target], observe, verifyCommitted));
      assert.equal(Exit.isSuccess(exit), success);
      assert.deepEqual(events, verified ? ['observe', 'verify'] : ['observe']);
    }
  },
);

test(
  'stop is mandatory on failed, interrupted and successful pushes, and failed shutdown is fatal',
  { skip: !process.env.MAIN_PLAN },
  async () => {
    const { Effect, Exit } = require('effect');
    const { withMigratorShutdown } = await import('./zerops-main-install.mjs');
    for (const [push, stop, success] of [
      [Effect.fail('push failed'), Effect.void, false],
      [Effect.interrupt, Effect.void, false],
      [Effect.succeed(migrator), Effect.fail('not stopped'), false],
      [Effect.succeed(migrator), Effect.void, true],
    ]) {
      const stopped = [];
      const api = { stopService: (id) => Effect.sync(() => stopped.push(id)).pipe(Effect.andThen(stop)) };
      const observedPush = push.pipe(Effect.tap(() => Effect.sync(() => assert.deepEqual(stopped, []))));
      const exit = await Effect.runPromiseExit(withMigratorShutdown(observedPush, api, services.migrator));
      assert.equal(Exit.isSuccess(exit), success);
      assert.deepEqual(stopped, [services.migrator]);
    }
  },
);

test(
  'fresh pushes use the reviewed directory and receipt for each setup in installation order',
  { skip: !process.env.MAIN_PLAN },
  async () => {
    const { Effect } = require('effect');
    const { installNode } = await import('./zerops-main-install.mjs');
    const assets = new Map(plan.units.map(({ setup, id }) => [setup, { plan: { appId: id } }]));
    const ctx = { plan, placement, assets };
    const pushes = [];
    for (const setup of ['party-registry', 'catalog', 'shellsuperapp']) {
      const deploy = ({ appDirectory, assetReceipt }) => {
        pushes.push([appDirectory, assetReceipt.plan.appId]);
        return Effect.succeed({
          ...migrator,
          nativeVersion: { ...migrator.nativeVersion, serviceStackId: services[setup] },
        });
      };
      await Effect.runPromise(installNode(ctx, setup, undefined, deploy));
    }
    assert.deepEqual(pushes, [
      [resolve('verticals/party-registry'), 'party-registry'],
      [resolve('verticals/catalog'), 'catalog'],
      [resolve('apps/shell-super-app'), 'shell-super-app'],
    ]);
  },
);
