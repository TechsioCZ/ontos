import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  assertInventory,
  assertMigration,
  assertReceipt,
  installationOrder,
  internalRecipe,
  pushArgs,
} from './zerops-main-install-contract.mjs';
import { lockWitness } from './zerops-main-install-lock.mjs';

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
  const check = (fresh) => assertInventory(plan, placement, placement, list, fresh);
  check(true);
  list[0].status = 'STOPPED';
  check(true);
  list[2].status = 'ACTIVE';
  assert.throws(() => check(true));
  check(false);
  list[3].status = 'ACTIVE';
  assert.throws(() => check(false));
  list[3].status = 'READY_TO_DEPLOY';
  list[0].status = 'ACTIVE';
  assert.throws(() => check(false));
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

test('the provider copy checks the live lock session before the privileged entrypoint, preserving verify-only', () => {
  const holder = { cluster: '123', db: '345', pid: 89, started: '100.000123' };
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
    `sh -c 'cd app && .zerops/node/bin/node scripts/zerops-main-install-lock.mjs ${witness} && PATH="$PWD/.zerops/node/bin:$PATH" exec node scripts/run-zerops-migrator.mjs'`,
  );
  assert.equal(copy.run.envVariables.ONTOS_MIGRATION_VERIFY_ONLY, 'true');
  assert.deepEqual(recipe.build.buildCommands, ['install']);
  assert.throws(() => internalRecipe([recipe], 'migrator', sha));
  assert.throws(() => internalRecipe([recipe, recipe], 'migrator', sha, witness));
});

// The workflow's app installation supplies the real Effect runtime and native publisher imports.
test(
  'stop is mandatory on failed, interrupted and successful pushes, and failed shutdown is fatal',
  { skip: !process.env.MAIN_PLAN },
  async () => {
    const { Effect, Exit } = createRequire(new URL('../../app/package.json', import.meta.url))('effect');
    const { withMigratorShutdown } = await import('./zerops-main-install.mjs');
    for (const [push, stop, success] of [
      [Effect.fail('push failed'), Effect.void, false],
      [Effect.interrupt, Effect.void, false],
      [Effect.succeed(migrator), Effect.fail('not stopped'), false],
      [Effect.succeed(migrator), Effect.void, true],
    ]) {
      const stopped = [];
      const api = { stopService: (id) => Effect.sync(() => stopped.push(id)).pipe(Effect.andThen(stop)) };
      const exit = await Effect.runPromiseExit(withMigratorShutdown(push, api, services.migrator));
      assert.equal(Exit.isSuccess(exit), success);
      assert.deepEqual(stopped, [services.migrator]);
    }
  },
);
