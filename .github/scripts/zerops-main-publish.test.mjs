import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { awaitFirstRoute, release, smoke } from './zerops-main-publish.mjs';

const account = 'a'.repeat(32);
const source = `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${'b'.repeat(32)}/values/active`;
const revision = 'c'.repeat(64);
const runtime = '{"deployment":{"appId":"shell-super-app"}}';
const composition = {
  revision,
  shell: { runtimeContract: { sha256: createHash('sha256').update(runtime).digest('hex') } },
};

// Model the handoff entirely in memory. The native tools own schema, provider and authority checks.
function fixture(baseline = null) {
  const units = ['catalog', 'privacy', 'shell-super-app'].map((id) => ({
    id,
    setup: id === 'shell-super-app' ? 'shellsuperapp' : id,
  }));
  const services = Object.fromEntries(
    ['spicedb', 'outbox-worker-host', ...units.map((u) => u.setup)].map((s, i) => [s, String(i).repeat(22)]),
  );
  const env = {
    GITHUB_REPOSITORY: 'TechsioCZ/ontos',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_SHA: '1'.repeat(40),
    RUNNER_TEMP: '/runner',
    MAIN_COMPOSITION_URL: source,
    CLOUDFLARE_ACCOUNT_ID: account,
    MAIN_PLAN: JSON.stringify({ units, sha: '1'.repeat(40) }),
    MAIN_PLACEMENT: JSON.stringify({ projectId: 'UaSxKjiwQJAAjdugIQq5ZQ', services, sha: '1'.repeat(40) }),
  };
  const files = new Map();
  const calls = [];
  const { projectId, sha } = JSON.parse(env.MAIN_PLACEMENT);
  const version = (serviceStackId) => ({
    serviceStackId,
    projectId,
    status: 'ACTIVE',
    sequence: 1,
    id: 'V'.repeat(22),
  });
  const receipt = (setup) => ({
    sourceEvidence: { kind: 'witnessed-clean-git-push', sourceRevision: sha },
    nativeVersion: version(services[setup]),
  });
  files.set('/runner/installation.json', {
    sha,
    projectId,
    targetRevision: revision,
    spicedb: receipt('spicedb'),
    outbox: receipt('outbox-worker-host'),
  });
  const builds = units.map((unit) => {
    const plan = { appId: unit.id, serviceId: `${unit.id}-service`, sourceRevision: env.GITHUB_SHA };
    files.set(`/runner/${unit.id}.assets.json`, { plan, stage: 'public-assets-retained' });
    files.set(`/runner/${unit.id}.receipt.json`, { ...receipt(unit.setup), plan, stage: 'node-backend-deployed' });
    return { unit, release: plan };
  });
  const ops = {
    activeVersion: version,
    awaitFirstRoute: (hash) => {
      assert.equal(baseline, null);
      assert.equal(hash, composition.shell.runtimeContract.sha256);
      calls.push({ command: 'awaitFirstRoute' });
    },
    runtimeSource: async () => source,
    planBuilds: async () => builds,
    read: (path) => {
      assert.ok(files.has(path), `Missing ${path}`);
      return files.get(path);
    },
    write: (path, data) => files.set(path, data),
    runNative(config, script, command, ...args) {
      assert.equal(config.ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL, source);
      const flag = (name) => args[args.indexOf(name) + 1];
      calls.push({ command, args, flag });
      if (script === 'scripts/publish-active-application-composition.mts')
        assert.equal(flag('--environment'), 'production');
      if (command === 'capture-approved-snapshot') {
        files.set(
          flag('--snapshot-file'),
          args.includes('--allow-absent')
            ? baseline
            : {
                composition,
                observedAt: new Date().toISOString(),
              },
        );
      }
      if (command === 'select') files.set(flag('--selection-file'), { removed: [], fresh: units });
      if (command === 'node-candidate')
        files.set(flag('--candidate-file'), { baseline, modules: ['catalog', 'privacy'] });
      if (command === 'prepare') files.set(flag('--expected-composition-file'), composition);
    },
    smoke(current) {
      assert.deepEqual(current, composition);
      calls.push({ command: 'smoke' });
    },
  };
  return { env, ops, files, calls, commands: () => calls.map(({ command }) => command) };
}

test('prepare proves absence and separates assets from deployed receipts; publication reuses the exact target', async () => {
  const { env, ops, files, calls, commands } = fixture();
  assert.equal(await release('prepare', env, ops), revision);
  assert.deepEqual(commands(), ['capture-approved-snapshot', 'select', 'node-candidate', 'prepare']);
  assert.equal(calls[1].flag('--target'), 'zerops');
  assert.equal(calls[1].flag('--baseline-file'), '/runner/baseline.json');
  assert.deepEqual(
    files.get(calls[1].flag('--impacted-units-file')),
    JSON.parse(env.MAIN_PLAN).units.map(({ id }) => ({ id })),
  );
  const preflight = calls[2];
  assert.equal(preflight.flag('--phase'), 'preflight');
  assert.ok(!preflight.args.includes('--approved-baseline-file'));
  assert.equal(preflight.flag('--shell-receipt-file'), '/runner/shell-super-app.assets.json');
  assert.equal(preflight.args.filter((v) => v === '--assets-receipt-file').length, 2);
  assert.ok(!preflight.args.includes('--receipt-file'));
  assert.equal(await release('publish', env, ops), revision);
  assert.deepEqual(commands().slice(4), [
    'node-candidate',
    'publish',
    'capture-approved-snapshot',
    'awaitFirstRoute',
    'smoke',
    '--keep-superseded',
    '--check',
  ]);
  const deployed = calls[4];
  assert.equal(deployed.flag('--phase'), 'deployed');
  assert.equal(deployed.flag('--shell-receipt-file'), '/runner/shell-super-app.receipt.json');
  assert.equal(deployed.args.filter((v) => v === '--receipt-file').length, 2);
  assert.ok(!deployed.args.includes('--assets-receipt-file'));
  assert.equal(calls[5].flag('--candidate-file'), deployed.flag('--candidate-file'));
  assert.notEqual(deployed.flag('--candidate-file'), preflight.flag('--candidate-file'));
  assert.equal(calls[5].flag('--expected-composition-file'), calls[3].flag('--expected-composition-file'));
});

test('replacement carries its original baseline into both phases and refuses changed deployment pins', async () => {
  const { env, ops, files, calls, commands } = fixture({ composition: { revision: 'd'.repeat(64) } });
  await release('prepare', env, ops);
  files.get('/runner/candidate.json').modules.pop();
  await assert.rejects(release('publish', env, ops), /differs/);
  for (const call of [calls[2], calls[4]]) assert.equal(call.flag('--approved-baseline-file'), '/runner/baseline.json');
  assert.ok(!commands().includes('publish'));
});

test('rejects a receipt for a different native service before observing or publishing it', async () => {
  const { env, ops, files, commands } = fixture();
  files.set('/runner/catalog.receipt.json', { plan: { serviceId: 'other' } });
  await assert.rejects(release('publish', env, ops), /Wrong release plan/);
  files.set('/runner/catalog.receipt.json', files.get('/runner/catalog.assets.json'));
  await assert.rejects(release('publish', env, ops), /receipt stage/);
  assert.deepEqual(commands(), []);
});

test('renewal uses only the native refresh, checks post-commit authority, and smokes the approved graph', async () => {
  const { env, ops, commands } = fixture();
  delete env.MAIN_PLAN;
  delete env.MAIN_PLACEMENT;
  env.GITHUB_EVENT_NAME = 'schedule';
  assert.equal(await release('refresh', env, ops), revision);
  assert.deepEqual(commands(), ['prove-greenfield', 'refresh', 'capture-approved-snapshot', 'smoke']);
  ops.read = () => ({ composition, observedAt: '2020-01-01T00:00:00Z' });
  await assert.rejects(release('refresh', env, ops), /stale/);
  assert.equal(commands().at(-1), 'capture-approved-snapshot');
});

test('another project, account, runtime namespace, key or branch cannot target publication', async () => {
  const { env, ops, commands } = fixture();
  for (const change of [
    { MAIN_PLACEMENT: JSON.stringify({ projectId: 'another-project' }) },
    { CLOUDFLARE_ACCOUNT_ID: 'd'.repeat(32) },
    { MAIN_COMPOSITION_URL: source.replace('b'.repeat(32), 'c'.repeat(32)) },
    { MAIN_COMPOSITION_URL: source.replace('/active', '/other') },
    { ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `${source}?override` },
    { GITHUB_REF: 'refs/heads/demo/sales-crm' },
    { GITHUB_EVENT_NAME: 'pull_request_target' },
    { GITHUB_EVENT_NAME: 'schedule' },
    { ZEROPS_PROJECT_ID: 'other' },
  ])
    await assert.rejects(release('publish', { ...env, ...change }, ops));
  ops.runtimeSource = async () => undefined;
  await assert.rejects(release('refresh', env, ops));
  assert.deepEqual(commands(), []);
});

test('public smoke requires exact runtime bytes, rendered login and anonymous API boundaries', async () => {
  const replies = new Map([
    ['/.well-known/ontos-shell-runtime.json', [runtime, 200]],
    ['/en/login', ['<input type="password"/>', 200]],
    ['/shell-super-app-api/auth/session', ['{"state":"anonymous"}', 200]],
    ['/shell-super-app-api/shell/composition', ['{"_tag":"ShellAuthenticationRequiredProblem"}', 401]],
  ]);
  const fetch = async (url, options) => {
    assert.equal(new URL(url).origin, 'https://ontos-prod.web-revolution.cz');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, { 'cache-control': 'no-cache' });
    const [body, status] = replies.get(new URL(url).pathname);
    return new Response(body, { status });
  };
  await smoke(composition, fetch);
  for (const [path, reply] of replies) {
    replies.set(path, ['{}', 200]);
    await assert.rejects(smoke(composition, fetch));
    replies.set(path, reply);
  }
});

test('a replaced internal service blocks publication and a failed public check cannot publish the access catalog', async () => {
  const { env, ops, files, commands } = fixture();
  await release('prepare', env, ops);
  const installed = files.get('/runner/installation.json');
  installed.outbox.nativeVersion.sequence++;
  await assert.rejects(release('publish', env, ops), /changed after installation/);
  assert.ok(!commands().includes('publish'));
  installed.outbox.nativeVersion.sequence--;
  ops.smoke = () => {
    throw new Error('not live');
  };
  await assert.rejects(release('publish', env, ops), /not live/);
  assert.ok(!commands().includes('--keep-superseded'));
});

test('first route waits through TLS, a missing route and a different 200 Shell; never follows redirects', async () => {
  const expected = {
    url: 'https://ontos-prod.web-revolution.cz/.well-known/ontos-shell-runtime.json',
    redirect: 'manual',
  };
  const ready = async (...replies) => {
    const requests = [];
    const fetch = async (url, options) => {
      const redirect = options?.redirect;
      requests.push({ url, redirect });
      if (url !== expected.url || redirect !== expected.redirect || requests.length > replies.length)
        return new Response(null, { status: 400 });
      const [status, body] = replies[requests.length - 1];
      return new Response(body, { status });
    };
    try {
      await awaitFirstRoute(composition.shell.runtimeContract.sha256, fetch, async () => {});
    } finally {
      assert.deepEqual(
        requests,
        replies.map(() => expected),
      );
    }
  };
  await ready([521], [525], [404], [200, '{}'], [200, runtime]);
  await assert.rejects(ready([302]), /Unexpected first-route response/);
  await assert.rejects(ready([200, new Uint8Array(4 * 1024 * 1024 + 1)]), /Oversized response/);
});

test('removing a released capability without adding another keeps the catalogue for publication and check', async () => {
  const { env, ops } = fixture({ composition: { revision: 'd'.repeat(64) } });
  const released = ['read', 'export'];
  const build = ['read'];
  const native = ops.runNative;
  const actions = [];
  ops.runNative = (config, script, command, ...args) => {
    if (script === 'scripts/authorization-catalog-publish.mts') {
      const flags = [command, ...args];
      if (released.some((key) => !build.includes(key)) && !flags.includes('--keep-superseded')) {
        throw new Error('removal would require a new release');
      }
      actions.push(flags.includes('--check') ? 'check' : 'publish');
    }
    native(config, script, command, ...args);
  };
  await release('prepare', env, ops);
  await release('publish', env, ops);
  assert.deepEqual(actions, ['publish', 'check']);
});

test('after a partial KV write only the frozen push is replayed, never preparation or installation', async () => {
  const { env, ops, calls, commands } = fixture({ composition: { revision: 'd'.repeat(64) } });
  await release('prepare', env, ops);
  const native = ops.runNative;
  let pointer;
  ops.runNative = (config, script, command, ...args) => {
    native(config, script, command, ...args);
    if (command !== 'publish') return;
    const target = ops.read(calls.at(-1).flag('--expected-composition-file'));
    if (!pointer) {
      pointer = structuredClone(target);
      throw new Error('Core rollback');
    }
    assert.deepEqual(target, pointer);
  };
  await release('publish', env, ops);
  assert.deepEqual(commands().slice(4, 9), [
    'node-candidate',
    'publish',
    'publish',
    'capture-approved-snapshot',
    'smoke',
  ]);
  assert.deepEqual(calls[5].args, calls[6].args);
});

test('a changed input blocks replay and a repeated failure never reaches smoke or catalogue publication', async () => {
  for (const change of [
    'selection',
    'baseline',
    'installation',
    'candidate',
    'deployed-candidate',
    'expected-composition',
    'catalog.receipt',
    null,
  ]) {
    const { env, ops, files, commands } = fixture();
    await release('prepare', env, ops);
    const native = ops.runNative;
    ops.runNative = (config, script, command, ...args) => {
      native(config, script, command, ...args);
      if (command !== 'publish') return;
      if (change) {
        const path = `/runner/${change}.json`;
        files.set(path, { ...files.get(path), changed: true });
      }
      throw new Error('Core rollback');
    };
    await assert.rejects(release('publish', env, ops), change ? /inputs changed/ : /Core rollback/);
    assert.deepEqual(commands().slice(5), change ? ['publish'] : ['publish', 'publish']);
  }
});

test(
  'native CLI accepts the real preflight and strict post-publication arguments',
  { skip: !process.env.MAIN_PLAN },
  async () => {
    const require = createRequire(new URL('../../app/package.json', import.meta.url));
    const { Effect } = require('effect');
    const { Command } = require('effect/cli');
    const { NodeServices } = require('@effect/platform-node');
    const { captureApprovedSnapshotCommand, prepareCommand } =
      await import('../../app/scripts/publish-active-application-composition.mts');
    const { env, ops, calls } = fixture();
    await release('prepare', env, ops);
    await release('publish', env, ops);
    const parsed = [];
    const parser = Command.make('publisher').pipe(
      Command.withSubcommands([
        Command.withHandler(captureApprovedSnapshotCommand, ({ allowAbsent, baselineOnly }) =>
          Effect.sync(() => {
            parsed.push({ allowAbsent, baselineOnly });
          }),
        ),
        Command.withHandler(prepareCommand, ({ observeBackends }) =>
          Effect.sync(() => {
            parsed.push({ observeBackends });
          }),
        ),
      ]),
    );
    const run = Command.runWith(parser, { version: '1.0.0', renderErrors: false });
    for (const { command, args } of calls) {
      if (command === 'capture-approved-snapshot' || command === 'prepare')
        await Effect.runPromise(run([command, ...args]).pipe(Effect.provide(NodeServices.layer)));
    }
    assert.deepEqual(parsed, [
      { allowAbsent: true, baselineOnly: true },
      { observeBackends: false },
      { allowAbsent: false, baselineOnly: false },
    ]);
  },
);
