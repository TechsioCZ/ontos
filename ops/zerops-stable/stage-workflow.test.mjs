import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { downloadConfig, nativeSetup, selectArtifact } from '../../.github/actions/deliver-stage/native-release.mjs';

// Behaviour of the STABLE workflow (.github/workflows/zerops-stage.yml), checked by running its shell steps with the
// runner's tools replaced by recorders.
const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const workflow = parse(readFileSync(new URL('../../.github/workflows/zerops-stage.yml', import.meta.url), 'utf8'));
const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);

test('STABLE only gives the builder short-lived reads of the two layers from the same Alpine proof', () => {
  const revision = 'a'.repeat(40);
  const digest = 'b'.repeat(64);
  const artifact = { id: 5, name: 'zerops-native', size_in_bytes: 510750854, expired: false, digest: `sha256:${digest}`,
    workflow_run: { id: 22, head_sha: revision } };
  const select = (...artifacts) => selectArtifact({ artifacts }, '22', revision, 'zerops-native');
  assert.deepEqual(select(artifact), { id: 5, digest, bytes: 510750854 });
  const store = { ...artifact, id: 6, name: 'zerops-dependencies', size_in_bytes: 345078674 };
  const selectStore = (...artifacts) => selectArtifact({ artifacts }, '22', revision, 'zerops-dependencies');
  assert.deepEqual(selectStore(store), { id: 6, digest, bytes: 345078674 });
  assert.throws(() => selectStore(artifact));
  assert.throws(() => select(store));
  assert.throws(() => selectStore({ ...store, workflow_run: { id: 23, head_sha: revision } }));
  assert.throws(() => selectStore({ ...store, workflow_run: { id: 22, head_sha: '0'.repeat(40) } }));
  assert.throws(() => selectArtifact({ artifacts: [artifact] }, '22', revision));
  assert.throws(() => select());
  assert.throws(() => select(artifact, artifact));
  for (const override of [{ expired: true }, { size_in_bytes: 0 }, { size_in_bytes: 1.5 }, { name: 'zerops-units-0' }, { digest: 'sha256:abc' },
    { workflow_run: { id: 21, head_sha: revision } }, { workflow_run: { id: 22, head_sha: '0'.repeat(40) } }]) {
    assert.throws(() => select({ ...artifact, ...override }));
  }
  const link = `https://result1.blob.core.windows.net/pack?sr=b&sp=r&sig=SECRET&se=${new Date(Date.now() + 600000).toISOString()}`;
  const transfers = downloadConfig(link, artifact.size_in_bytes).trim().split('\nnext\n');
  assert.equal(transfers.length, 8);
  let offset = 0;
  for (const [index, transfer] of transfers.entries()) {
    assert.ok(transfer.includes(`url = "${link}"`));
    assert.ok(transfer.includes(`output = "native.part${index}"`));
    const [, start, end] = /^range = "(\d+)-(\d+)"$/m.exec(transfer);
    assert.equal(Number(start), offset);
    assert.ok(transfer.includes(`max-filesize = ${Number(end) - offset + 1}\n`));
    offset = Number(end) + 1;
  }
  assert.equal(offset, artifact.size_in_bytes);
  assert.throws(() => downloadConfig(link, NaN));
  for (const bad of [null, link.replace('https:', 'http:'), link.replace('.net', '.net.example.com'),
    link.replace('sp=r', 'sp=rw'), link.replace('sr=b', 'sr=c'), `${link}"\ntrace = -`,
    link.replace(/se=.*/, 'se=2000-01-01'), link.replace(/se=.*/, 'se=2099-01-01')]) {
    assert.throws(() => downloadConfig(bad, artifact.size_in_bytes), (error) => !error.message.includes('SECRET'));
  }
  const source = readFileSync(new URL('../../app/zerops.yaml', import.meta.url), 'utf8');
  const app = parse(source).zerops.find(({ setup }) => setup === 'app');
  const { zerops: [native] } = parse(nativeSetup(source));
  assert.deepEqual(native.run, app.run);
  assert.deepEqual(native.deploy, app.deploy);
  assert.deepEqual(native.build.addToRunPrepare, app.build.addToRunPrepare);
  assert.deepEqual(native.build.deployFiles, app.build.deployFiles);
  assert.equal(native.build.cache, '.native-dependencies.tar.zst');
});

test('Alpine assembly authenticates both layers before promotion and reuses only exact verified store bytes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ontos-native-assembly-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const write = (file, body) => writeFileSync(join(root, file), body);
  const pack = join(root, 'pack');
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  mkdirSync(join(pack, '.zerops-release/store'), { recursive: true });
  write('pack/.zerops-release/app.tar.zst', 'proven');
  write('pack/.zerops-release/store/dependencies.tar.zst.sha256', `${hash('verified-store')}\n`);
  write('pack/revision', 'revision');
  write('pack/digests.tsv', 'units');
  execFileSync('tar', ['-cf', 'native.tar', 'revision', 'digests.tsv', '.zerops-release'], { cwd: pack });
  execFileSync('zip', ['-0', '-q', 'payload.zip', 'native.tar'], { cwd: pack });
  const packStore = (body) => {
    write('pack/dependencies.tar.zst', body);
    execFileSync('zip', ['-0', '-q', 'dependencies.zip', 'dependencies.tar.zst'], { cwd: pack });
    write('dependencies.sha256', `${hash(readFileSync(join(pack, 'dependencies.zip')))}  native.zip\n`);
  };
  packStore('verified-store');
  write('curl', `#!/bin/sh
set -eu
test "$1" = -q
case "$*" in
  *dependencies.conf*) grep -q SECRET dependencies.conf; echo get >>store-requests; payload=pack/dependencies.zip ;;
  *) grep -q SECRET download.conf; payload=pack/payload.zip ;;
esac
# Complete in reverse order. A truncated part must never reach extraction.
tail -c +12 "$payload" >native.part1
head -c 11 "$payload" >native.part0
if test -f truncate; then : >native.part1; fi
`);
  chmodSync(join(root, 'curl'), 0o700);
  const assemble = () => {
    write('download.conf', 'SECRET');
    write('dependencies.conf', 'SECRET');
    const result = spawnSync('sh', [new URL('../../.github/actions/deliver-stage/assemble-native.sh', import.meta.url).pathname],
      { cwd: root, encoding: 'utf8', env: { PATH: `${root}:${process.env.PATH}` } });
    assert.doesNotMatch(result.stdout + result.stderr, /SECRET/);
    for (const name of ['download.conf', 'dependencies.conf', 'native.zip', 'native.tar', 'native.part0', 'native.part1']) assert.ok(!existsSync(join(root, name)));
    assert.ok(!readdirSync(root).some((name) => name.startsWith('.assembly.')));
    return result;
  };
  const expected = hash(readFileSync(join(pack, 'payload.zip')));
  const released = join(root, '.zerops-release/app.tar.zst');
  for (const [digest, revision, units] of [['0'.repeat(64), 'revision', 'units'], [expected, 'wrong', 'units'],
    [expected, 'revision', 'wrong']]) {
    write('native.sha256', `${digest}  native.zip\n`);
    write('expected-revision', revision);
    write('expected-units', units);
    assert.notEqual(assemble().status, 0);
    assert.ok(!existsSync(released));
  }
  write('expected-units', 'units');
  write('truncate', '');
  assert.notEqual(assemble().status, 0);
  assert.ok(!existsSync(released));
  rmSync(join(root, 'truncate'));
  assert.ok(!existsSync(join(root, 'store-requests')));
  const cache = join(root, '.native-dependencies.tar.zst');
  const promote = (requests) => {
    const success = assemble();
    assert.equal(success.status, 0, success.stderr);
    assert.equal(readFileSync(released, 'utf8'), 'proven');
    assert.equal(readFileSync(join(root, '.zerops-release/store/dependencies.tar.zst'), 'utf8'), 'verified-store');
    assert.equal(readFileSync(cache, 'utf8'), 'verified-store');
    assert.equal(readFileSync(join(root, 'store-requests'), 'utf8'), 'get\n'.repeat(requests));
    rmSync(join(root, '.zerops-release'), { recursive: true });
  };
  promote(1);
  promote(1);
  write('.native-dependencies.tar.zst', 'corrupt');
  promote(2);
  rmSync(cache);
  symlinkSync(pack, cache);
  promote(3);
  assert.ok(!existsSync(join(pack, 'dependencies.next')));
  rmSync(cache);
  mkdirSync(cache);
  assert.notEqual(assemble().status, 0);
  assert.ok(!existsSync(released));
  rmSync(cache, { recursive: true });
  write('dependencies.sha256', `${'0'.repeat(64)}  native.zip\n`);
  assert.notEqual(assemble().status, 0);
  assert.ok(!existsSync(released));
  assert.ok(!existsSync(cache));
  packStore('authenticated but from a different installation');
  assert.notEqual(assemble().status, 0);
  assert.ok(!existsSync(released));
  assert.ok(!existsSync(cache));
});

test('deploy-only containers install the right standalone server, never a partial or mismatched one', (t) => {
  const { zerops } = parse(readFileSync(new URL('../../app/zerops.yaml', import.meta.url), 'utf8'));
  for (const [setup, name] of [['storefront', 'akros-storefront'], ['n1', 'n1-storefront']]) {
    const root = mkdtempSync(join(tmpdir(), 'ontos-direct-deploy-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const commands = zerops.find((entry) => entry.setup === setup).run.initCommands;
    const init = () => spawnSync('sh', ['-ec', commands.join('\n')], { cwd: root, encoding: 'utf8' });
    const app = join(root, 'app');
    const archive = join(app, '.zerops-storefront.tar.gz');
    const manifest = join(app, '.zerops-storefront.json');
    const server = join(name, name, 'server.js');
    const live = join(app, '.zerops/runtime', server);
    mkdirSync(app);
    mkdirSync(join(root, name, name), { recursive: true });
    writeFileSync(join(root, server), 'tested');
    execFileSync('tar', ['-czf', archive, name], { cwd: root });
    const record = (overrides = {}) => writeFileSync(manifest, JSON.stringify({
      setup, package: name, arch: process.arch, node: process.versions.node, nativeAddons: 0,
      archiveSha256: createHash('sha256').update(readFileSync(archive)).digest('hex'), ...overrides,
    }));
    for (const wrong of [{ setup: 'wrong' }, { node: '0.0.0' }, { arch: 'wrong' }, { nativeAddons: 1 }]) {
      record(wrong);
      assert.notEqual(init().status, 0);
      assert.ok(!existsSync(live));
    }
    record();
    const installed = init();
    assert.equal(installed.status, 0, installed.stderr);
    writeFileSync(live, 'interrupted');
    assert.equal(init().status, 0);
    assert.equal(readFileSync(live, 'utf8'), 'tested');
    writeFileSync(archive, 'truncated');
    assert.notEqual(init().status, 0);
    assert.equal(readFileSync(live, 'utf8'), 'tested');
  }
});

test('stage takes only the selected proven Next server, with its own build id and the checkout configuration', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ontos-proven-front-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = 'scripts/zerops/build-storefront.sh';
  const sha = 'a'.repeat(40);
  const env = { PATH: process.env.PATH, RELEASE_SHA: sha, RUNNER_TEMP: directory, GITHUB_ENV: join(directory, 'env') };
  const check = steps.find((step) => step.name === 'Verify the selected storefronts before any mutation');
  const take = (AKROS, N1) => spawnSync('bash', ['-eo', 'pipefail', '-c', check.run], {
    cwd: directory, encoding: 'utf8', env: { ...env, AKROS: String(AKROS), N1: String(N1) },
  });
  const digest = (data) => createHash('sha256').update(data).digest('hex');
  mkdirSync(join(directory, 'scripts/zerops'), { recursive: true });
  writeFileSync(join(directory, script), readFileSync(new URL(`../../app/${script}`, import.meta.url)));
  writeFileSync(join(directory, 'zerops.yaml'), 'from the checkout');
  execFileSync('git', ['init', '-q'], { cwd: directory, env });
  const stage = (setup, name) => {
    const dir = join(directory, 'proven-storefronts', `zerops-storefront-${setup}`);
    const server = join(directory, name, name);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(server, '.next'), { recursive: true });
    writeFileSync(join(server, 'server.js'), 'process.exitCode = 0;');
    writeFileSync(join(server, '.next/BUILD_ID'), 'tested-build');
    writeFileSync(join(dir, 'zerops.yaml'), 'never copied');
    const archive = join(dir, '.zerops-storefront.tar.gz');
    execFileSync('tar', ['-czf', archive, name], { cwd: directory });
    const manifest = { setup, package: name, sourceRevision: sha, platform: 'linux', arch: 'x64', node: process.versions.node,
      inputDigest: digest(''), nativeAddons: 0, archiveSha256: digest(readFileSync(archive)) };
    const record = (overrides = {}) =>
      writeFileSync(join(dir, '.zerops-storefront.json'), JSON.stringify({ ...manifest, ...overrides }));
    record();
    return { archive, record };
  };
  const akros = stage('storefront', 'akros-storefront');
  const selected = take(true, false);
  assert.equal(selected.status, 0, selected.stderr);
  const push = join(directory, 'storefront-push/storefront/app');
  assert.deepEqual(readFileSync(join(push, '.zerops-storefront.tar.gz')), readFileSync(akros.archive));
  assert.equal(readFileSync(join(push, 'zerops.yaml'), 'utf8'), 'from the checkout');
  assert.notEqual(take(true, true).status, 0);
  const n1 = stage('n1', 'n1-storefront');
  for (const mismatch of [{ sourceRevision: 'b'.repeat(40) }, { inputDigest: 'a'.repeat(64) },
    { setup: 'storefront' }, { package: 'akros-storefront' }, { nativeAddons: 1 }, { node: '0.0.0' }]) {
    n1.record(mismatch);
    assert.notEqual(take(false, true).status, 0);
  }
  n1.record();
  const full = take(true, true);
  assert.equal(full.status, 0, full.stderr);
  assert.equal(readFileSync(env.GITHUB_ENV, 'utf8'), 'STAGE_N1_BUILD_ID=tested-build\n');
  writeFileSync(n1.archive, readFileSync(akros.archive));
  assert.notEqual(take(false, true).status, 0);
  n1.record({ archiveSha256: digest(readFileSync(n1.archive)) });
  assert.notEqual(take(false, true).status, 0);
});

/** Runs a step's shell under strict Bash in a scratch directory; `tools` are scripts put first on PATH. */
const runStep = (step, env, tools = {}, plan) => {
  const directory = mkdtempSync(join(tmpdir(), 'ontos-stage-step-'));
  try {
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    for (const [name, body] of Object.entries(tools)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const runner = join(directory, 'runner');
    mkdirSync(runner);
    if (Object.hasOwn(tools, 'zcli')) symlinkSync(new URL('../', import.meta.url), join(directory, 'ops'));
    if (plan) {
      mkdirSync(join(runner, 'zerops-delivery'));
      writeFileSync(join(runner, 'zerops-delivery', 'plan.json'), JSON.stringify(plan));
    }
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      timeout: Object.hasOwn(tools, 'zcli') ? 10000 : undefined,
      cwd: directory,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: join(directory, 'github-output'),
        GITHUB_ENV: join(directory, 'github-env'),
        GITHUB_STEP_SUMMARY: join(directory, 'summary'),
        RUNNER_TEMP: runner,
        SCRATCH: directory,
        ...env,
      },
    });
    const read = (name) => (existsSync(join(directory, name)) ? readFileSync(join(directory, name), 'utf8') : '');
    return { ...result, calls: read('calls'), runner, state: readdirSync(runner) };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

const joins = steps.filter((step) => ['vpn', 'portal-vpn'].includes(step.id));
const stable = { ZEROPS_PROJECT_ID: 't1ljmn3DRDafgi8AuPvhdQ', ZEROPS_TOKEN: 'fake-token' };
const vpnTools = {
  node: 'echo "$SCRATCH/bin/zcli"',
  sudo: 'case "$1" in --preserve-env=*) shift;; esac; exec "$@"',
  ip: 'test -f "$SCRATCH/tunnel"',
  zcli: `echo "$2" >>"$SCRATCH/calls"
    echo "$ZEROPS_TOKEN" >&2
    case "$2" in
      up) touch "$SCRATCH/tunnel" "$ZEROPS_WG_CONFIG_FILE_PATH";;
      down|clear) rm -f "$SCRATCH/tunnel";;
    esac`,
  getent: `test "$1 $2" = 'hosts db18.zerops' || exit 1
    case "$SCENARIO" in
      retry) test "$(grep -c up "$SCRATCH/calls")" = 2;;
      never) exit 1;;
    esac`,
  nc: `test "$*" = '-z -w 3 db18.zerops 5432' || exit 1
    echo tcp >>"$SCRATCH/calls"
    [ "$SCENARIO" != closed ] || [ "$(grep -c tcp "$SCRATCH/calls")" = 2 ]`,
  sleep: ':',
  // Exercise actual timeouts, scaling only the two 75-second attempt budgets.
  timeout: `PATH=$(echo "$PATH" | cut -d: -f2-)
    real=$(command -v timeout); export PATH="$SCRATCH/bin:$PATH"
    if [ "$3" = 75 ]; then shift 3; exec "$real" 1 "$@"; fi
    exec "$real" "$@"`,
};

test('all three STABLE joins reconnect once when DNS is missing', () => {
  assert.equal(joins.length, 3);
  for (const step of joins) {
    const result = runStep(step, { ...stable, SCENARIO: 'retry' }, vpnTools);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.calls, 'up\ndown\nup\ntcp\n');
    assert.match(result.stderr, /db18\.zerops:5432 unavailable; resolver=\S* db18\.zerops=no tunnel=present/);
    assert.doesNotMatch(result.stderr, /fake-token/);
  }
});

test('DNS alone is not ready: wait for the database port', () => {
  const result = runStep(joins[0], { ...stable, SCENARIO: 'closed' }, vpnTools);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls, 'up\ntcp\ntcp\n');
});

test('permanent DNS failure exhausts both budgets and removes VPN state', () => {
  const result = runStep(joins[0], { ...stable, SCENARIO: 'never' }, vpnTools);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.calls, 'up\ndown\nup\nclear\n');
  assert.deepEqual(result.state, []);
});

test('the join refuses a different project before running zcli', () => {
  const result = runStep(joins[0], { ...stable, ZEROPS_PROJECT_ID: 'other' }, vpnTools);
  assert.equal(result.status, 1);
  assert.equal(result.calls, '');
});

const mode = workflow.jobs['outbox-dead-delivery'];
const requestCheck = mode.steps.find((step) => step.env?.ACTION && !step.env.ZEROPS_TOKEN);
const checkoutOf = (job) => job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));

const trunkOf = (job) => job.steps.find((step) => step.env?.GH_TOKEN);
const targetOf = (job) => job.steps.find((step) => step.env?.EXPECTED_PROJECT);

test('a reviewed transition blocks operator dispatch before checkout', () => {
  const guard = mode.steps.find((step) => step.if?.includes('inputs.reviewed_transition'));
  assert.ok(guard && !guard['continue-on-error']);
  assert.ok(mode.steps.indexOf(guard) < mode.steps.indexOf(checkoutOf(mode)));
  // Interpret only input comparisons, never execute workflow expressions as JS.
  const refuses = (inputs) => guard.if.split('&&').every((term) => {
    const match = /^inputs\.(\w+)\s*(!=|==)\s*'([^']*)'$/u.exec(term.trim());
    assert.ok(match && Object.hasOwn(inputs, match[1]), term);
    const [, key, operator, value] = match;
    return operator === '!=' ? inputs[key] !== value : inputs[key] === value;
  });
  assert.equal(refuses({ mode: 'outbox-dead-delivery', reviewed_transition: '' }), false);
  assert.equal(refuses({ mode: 'outbox-dead-delivery', reviewed_transition: 'reviewed' }), true);
  assert.equal(runStep(guard, {}).status, 1);
});

const secretsOf = (value) => [...JSON.stringify(value).matchAll(/secrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);
const varsOf = (value) => [...JSON.stringify(value).matchAll(/vars\.([A-Z0-9_]+)/gu)].map(([, name]) => name);
const REQUEST = {
  ACTION: 'release',
  MESSAGE_ID: '510a39db-7124-4bda-8e18-b26fb8c1c982',
  OPERATOR: 'github:release-manager',
  REASON: 'Search work of the old release; it can\'t run it. $(touch pwned) `touch pwned` "quoted" ${HOME}',
  TENANT_ID: '3f3bacd0-8dc8-4228-820a-5b245f15c8c0',
  WORKER_KEY: 'commerce.search.run-search-projection-work',
};
const LIST = {
  ACTION: 'list',
  MESSAGE_ID: '',
  OPERATOR: 'github:release-manager',
  REASON: '',
  TENANT_ID: '',
  WORKER_KEY: '',
};

test('the operator mode sits behind every guard a delivery sits behind, with only the Zerops token', () => {
  const { inputs } = workflow.on.workflow_dispatch;
  assert.deepEqual(inputs.mode.options, ['deliver', 'outbox-dead-delivery']);
  assert.equal(inputs.mode.default, 'deliver');
  assert.deepEqual(inputs.action.options, ['list', 'release']);
  const deliver = workflow.jobs.deliver;
  assert.deepEqual(mode.concurrency, deliver.concurrency);
  assert.deepEqual(mode.environment, deliver.environment);
  assert.deepEqual(mode.permissions, { contents: 'read' });
  assert.deepEqual([...new Set(secretsOf(mode))], ['ZEROPS_TOKEN']);
  assert.deepEqual([...new Set(varsOf(mode))].sort(), ['ZEROPS_APP_SERVICE_ID', 'ZEROPS_PROJECT_ID']);
  assert.deepEqual(targetOf(mode).env, targetOf(deliver).env);
  assert.ok(mode.steps.indexOf(requestCheck) < mode.steps.indexOf(trunkOf(mode)));
  assert.ok(mode.steps.indexOf(mode.steps.find((step) => step.if?.includes('inputs.reviewed_transition'))) < mode.steps.indexOf(requestCheck));
  for (const job of [mode, deliver]) {
    const checkout = checkoutOf(job);
    const beforeCheckout = job.steps.slice(0, job.steps.indexOf(checkout));
    assert.deepEqual(secretsOf(beforeCheckout), []);
    for (const gate of [trunkOf(job), targetOf(job), ...(job === mode ? [requestCheck] : [])]) {
      assert.ok(beforeCheckout.includes(gate) && !gate.if && !gate['continue-on-error']);
    }
    const target = targetOf(job);
    const env = { ...target.env, GITHUB_EVENT_NAME: 'workflow_dispatch', ZEROPS_PROJECT_ID: 't1ljmn3DRDafgi8AuPvhdQ', STAGE_SHELL_URL: 'https://ontos-stage.web-revolution.cz' };
    assert.equal(runStep(target, env).status, 0);
    for (const key of ['GITHUB_EVENT_NAME', 'ZEROPS_PROJECT_ID', 'STAGE_SHELL_URL']) {
      assert.equal(runStep(target, { ...env, [key]: 'wrong' }).status, 1);
    }
  }
});

test('the operator request is checked on the runner before anything connects', () => {
  const check = requestCheck;
  for (const accepted of [REQUEST, LIST]) {
    const result = runStep(check, accepted);
    assert.equal(result.status, 0, result.stderr);
  }
  for (const change of [
    { ACTION: 'redrive' },
    { ACTION: '' },
    { ...LIST, TENANT_ID: REQUEST.TENANT_ID },
    { ...LIST, MESSAGE_ID: REQUEST.MESSAGE_ID },
    { ...LIST, WORKER_KEY: REQUEST.WORKER_KEY },
    { ...LIST, REASON: 'why' },
    { TENANT_ID: '' },
    { TENANT_ID: REQUEST.TENANT_ID.toUpperCase() },
    { MESSAGE_ID: '' },
    { MESSAGE_ID: `${REQUEST.MESSAGE_ID}; rm -rf /` },
    { WORKER_KEY: '' },
    { WORKER_KEY: 'Commerce.Search' },
    { WORKER_KEY: '$(id)' },
    { REASON: '' },
    { REASON: '   ' },
    { REASON: 'two\nlines' },
    { REASON: 'x'.repeat(501) },
  ]) {
    const result = runStep(check, { ...REQUEST, ...change });
    assert.notEqual(result.status, 0, JSON.stringify(change));
  }
});

test('the tool step passes each value as one inert argument, the dispatcher as operator', () => {
  const run = mode.steps.find((step) => step.env?.OPERATOR && step.env.ZEROPS_TOKEN);
  assert.equal(run.env.OPERATOR, 'github:${{ github.actor }} (Zerops STABLE Release outbox-dead-delivery)');
  const node = 'for a in "$@"; do printf "%s\\n" "$a"; done >>"$SCRATCH/calls"';
  const result = runStep(run, REQUEST, { node, touch: 'echo touched >>"$SCRATCH/calls"' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.trimEnd().split('\n'), [
    'ops/zerops-stable/outbox-dead-delivery.mjs',
    '--action=release',
    `--tenant-id=${REQUEST.TENANT_ID}`,
    `--message-id=${REQUEST.MESSAGE_ID}`,
    `--worker-key=${REQUEST.WORKER_KEY}`,
    `--operator=${REQUEST.OPERATOR}`,
    `--reason=${REQUEST.REASON}`,
  ]);
  // The tool step follows the VPN join, and the join is cleared whatever happens.
  const vpn = mode.steps.findIndex((step) => step.id === 'vpn');
  assert.ok(vpn >= 0 && vpn < mode.steps.indexOf(run));
});

const deliver = workflow.jobs.deliver;
const deliverAt = (name) => {
  const index = deliver.steps.findIndex((step) => step.name === name);
  assert.ok(index >= 0, name);
  return index;
};

test('a release records earlier field paths and publishes its access catalog first once STABLE serves it, before the Commerce portal', () => {
  const served = deliverAt('Deliver and verify stage');
  const catalogs = deliverAt('Collect the access catalog of every release');
  const vpn = deliver.steps.findIndex((step) => step.id === 'portal-vpn');
  const access = deliverAt('Record earlier field paths and publish the access catalog');
  const portal = deliverAt('Reconcile the Commerce portal');
  const prepare = deliverAt('Prepare the Commerce portal for the rolling app push');
  const prepared = deliverAt('Require prepared portal settings before the app push');
  assert.ok(deliverAt('Mark the actual deployment attempt') < prepare && prepare < prepared && prepared < served);
  assert.equal(deliver.steps[prepare].background, true);
  assert.equal(deliver.steps[prepared].wait, deliver.steps[prepare].id);
  assert.equal(deliver.steps[prepare].if, deliver.steps[access].if);
  assert.equal(deliver.steps[portal].if, deliver.steps[access].if);
  assert.equal(deliver.steps[prepare].env.STAGE_PORTAL_PHASE, 'prepare');
  assert.equal(deliver.steps[portal].env.STAGE_PORTAL_PHASE, 'activate');
  const markets = deliverAt('Verify the B2C markets response for each STABLE storefront');
  const collected = deliverAt('Require complete release catalog inputs');
  assert.ok(catalogs < served && served < collected && collected < vpn && vpn < access && access < portal);
  assert.equal(deliver.steps[catalogs].background, true);
  assert.equal(deliver.steps[collected].wait, deliver.steps[catalogs].id);
  assert.equal(deliver.steps[catalogs].if, deliver.steps[access].if);
  for (const join of deliver.steps.filter((step) => step.wait)) {
    assert.equal(join.if, undefined, `GitHub refuses a conditional wait for ${join.wait} at dispatch`);
  }
  assert.ok(access < markets);
  const step = deliver.steps[access];
  for (const index of [catalogs, collected, access]) {
    assert.ok(!deliver.steps[index]['continue-on-error']);
  }
  assert.deepEqual(secretsOf(step), ['ZEROPS_TOKEN']);
  assert.equal(step.env.STABLE_REVIEWED_TRANSITION, '${{ inputs.reviewed_transition }}');
  const result = runStep(step, {}, { mise: 'printf "%s\\0" "$@" >"$SCRATCH/calls"; exit 42' });
  assert.equal(result.status, 42);
  assert.deepEqual(result.calls.split('\0').slice(0, -1), ['exec', '--', 'node', 'ops/zerops-stable/stage-access-release.mjs', '--catalogs', join(result.runner, 'catalogs')]);
});

test('the release collects each distinct sales-stable catalog once, oldest first, through the API', () => {
  const step = deliver.steps[deliverAt('Collect the access catalog of every release')];
  assert.equal(step.env.GH_TOKEN, '${{ github.token }}');
  // Tags as the API lists them (by name), three of them with the same catalog.
  const blobs = {
    'sales-stable/2026-12-17': 'b1',
    'sales-stable/2026-12-17-2': 'b2',
    'sales-stable/2026-12-17-10': 'b3',
    'sales-stable/2026-12-18': 'b3',
    'sales-stable/2026-12-19-3': 'b2',
  };
  const gh = [
    'echo "gh $*" >>"$SCRATCH/calls"',
    'case "$*" in',
    `  *matching-refs*) printf '%s\\n' ${Object.keys(blobs).map((tag) => `refs/tags/${tag}`).join(' ')} ;;`,
    ...Object.entries(blobs).map(([tag, blob]) => `  *contents/app/topology?ref=${tag}\\ *) echo ${blob} ;;`),
    '  *git/blobs/*) echo "{\\"blob\\":\\"${4##*/}\\"}" ;;',
    '  *) exit 9 ;;',
    'esac',
  ].join('\n');
  const result = runStep(step, { GITHUB_REPOSITORY: 'owner/repo', GH_TOKEN: 'token' }, { gh });
  assert.equal(result.status, 0, result.stderr);
  const fetched = result.calls.split('\n').filter((line) => line.includes('git/blobs/'));
  // 2026-12-17, -2, -10 in version order; 2026-12-18 and 2026-12-19-3 repeat a catalog.
  assert.deepEqual(
    fetched.map((line) => line.split('/').at(-1)),
    ['b1', 'b2', 'b3'],
  );
  const none = runStep(step, { GITHUB_REPOSITORY: 'owner/repo', GH_TOKEN: 'token' }, { gh: 'exit 0' });
  assert.notEqual(none.status, 0);
});


test('both dispatch paths require a commit already on trunk before checkout', () => {
  assert.equal(checkoutOf(mode).with.ref, '${{ github.sha }}');
  assert.equal(checkoutOf(deliver).with.ref, '${{ steps.release.outputs.sha }}');
  assert.equal(trunkOf(deliver).id, 'release');
  const sha = 'a'.repeat(40);
  const gh = `case "$2" in
    repos/org/repo/branches/demo/sales-crm) echo head ;;
    repos/org/repo/compare/head...$GITHUB_SHA) echo "$POSITION" ;;
    *) exit 42 ;;
  esac`;
  for (const step of [trunkOf(deliver), trunkOf(mode)]) {
    for (const POSITION of ['behind', 'identical', 'ahead', 'diverged']) {
      const result = runStep(step, { POSITION, GITHUB_SHA: sha, GITHUB_REPOSITORY: 'org/repo' }, { gh });
      assert.equal(result.status, ['behind', 'identical'].includes(POSITION) ? 0 : 1);
    }
  }
  const moved = runStep(trunkOf(deliver), { REQUESTED: 'b'.repeat(40), GITHUB_SHA: sha, POSITION: 'behind', GITHUB_REPOSITORY: 'org/repo' }, { gh });
  assert.equal(moved.status, 1);
});

test('manual app-akros delivery requires matching scoped history and action selections', () => {
  const gate = workflow.jobs.deliver.steps.find((step) => step.id === 'scope');
  const outputs = { app: 'true', storefront: 'true', shop: 'false', n1: 'false', full: 'false', any: 'true' };
  const plan = { full: false, services: ['app', 'storefront'] };
  const check = (changes = {}, artifact = plan, flags = outputs) => runStep(gate, {
    GITHUB_EVENT_NAME: 'workflow_dispatch', MODE: 'deliver', STAGE_DELIVERY_SCOPE: 'app-akros',
    OUTPUTS: JSON.stringify(flags), ...changes,
  }, {}, artifact).status;
  assert.equal(check(), 0);
  assert.equal(check({ STAGE_DELIVERY_SCOPE: workflow.on.workflow_dispatch.inputs.scope.default },
    { full: true, services: [...plan.services, 'shop', 'n1'] }, { ...outputs, full: 'true', shop: 'true', n1: 'true' }), 0);
  for (const changes of [{ MODE: 'outbox-dead-delivery' }, { GITHUB_EVENT_NAME: 'push' }, { STAGE_DELIVERY_SCOPE: 'other' }]) {
    assert.notEqual(check(changes), 0);
  }
  for (const service of ['shop', 'n1']) {
    assert.notEqual(check({}, { ...plan, services: [...plan.services, service] }), 0);
    assert.notEqual(check({}, plan, { ...outputs, [service]: 'true' }), 0);
  }
  assert.notEqual(check({}, { ...plan, services: ['app'] }), 0);
  assert.notEqual(check({}, { ...plan, full: true }), 0);
  assert.notEqual(check({}, plan, { ...outputs, storefront: 'false' }), 0);
  const operator = mode.steps.find((step) => step.env?.STAGE_DELIVERY_SCOPE);
  assert.equal(runStep(operator, { STAGE_DELIVERY_SCOPE: 'all' }).status, 0);
  assert.notEqual(runStep(operator, { STAGE_DELIVERY_SCOPE: 'app-akros' }).status, 0);
});

test('access publication overlaps only accepted store pushes; every selected store must finish before portal activation', () => {
  const join = deliverAt('Wait for the storefront deployments');
  const route = deliverAt('Route the N1 stage hostname');
  const started = deliverAt('Deliver and verify stage');
  const access = deliverAt('Record earlier field paths and publish the access catalog');
  assert.ok(started < access && access < join && join < route && route < deliverAt('Reconcile the Commerce portal'));
  const step = deliver.steps[join];
  assert.equal(deliver.steps[started].id, 'delivery');
  assert.match(step.if, /^always\(\) && steps\.delivery\.outcome == 'success' && /u);
  assert.ok(!step['continue-on-error']);
  assert.equal(deliver.steps[route].if, `\${{ !cancelled() && steps.${step.id}.outcome == 'success' && steps.plan.outputs.n1 == 'true' }}`);
  assert.ok(!secretsOf(deliver.steps[started]).includes('CLOUDFLARE_API_TOKEN'));
  assert.ok(secretsOf(deliver.steps[route]).includes('CLOUDFLARE_API_TOKEN'));
  for (const stores of [['storefront'], ['shop'], ['n1'], ['storefront', 'shop', 'n1']]) {
    const env = Object.fromEntries(['storefront', 'shop', 'n1'].map((name) => [`PUSH_${name.toUpperCase()}`, String(stores.includes(name))]));
    const result = runStep({ run: `bash() { printf '%s\\0' "$@" >"$SCRATCH/calls"; return 43; }\n${step.run}` }, env);
    assert.equal(result.status, 43);
    assert.deepEqual(result.calls.split('\0').slice(0, -1), ['app/scripts/zerops/stage-push.sh', 'wait', ...stores]);
  }
});

test('origin probes respect app-akros while normal delivery still checks all four services', () => {
  const probe = deliver.steps[deliverAt('Check that the stage origins answer')];
  assert.equal(probe.env.STAGE_DELIVERY_SCOPE, '${{ inputs.scope }}');
  const calls = (scope) => runStep(probe, {
    STAGE_DELIVERY_SCOPE: scope, STAGE_SHELL_URL: 'app', STAGE_STOREFRONT_URL: 'akros', STAGE_SHOP_URL: 'shop', STAGE_N1_URL: 'n1',
  }, { curl: 'for url do :; done; echo "$url" >> "$SCRATCH/calls"; echo 200' }).calls.trim().split('\n');
  assert.deepEqual(calls('all'), ['app', 'akros', 'shop', 'n1']);
  assert.deepEqual(calls('app-akros'), ['app', 'akros']);
});

test('scoped browser runs exclude N1 even when its URL falls back to STABLE', () => {
  const suite = workflow.jobs.e2e.steps.find((step) => step.env?.AKROS_URL);
  const run = (scope) => runStep(suite, { STAGE_DELIVERY_SCOPE: scope }, {
    npm: `test "$1 $2 $3 $4" = 'run run -- --exclude-tag' || exit 2
      for tag in akros staff akros-next n1; do
        case ",$5," in *,$tag,*) continue ;; esac
        echo "$tag" >> "$SCRATCH/calls"
      done`,
  });
  for (const [scope, selected] of [['all', ['akros', 'staff', 'n1']], ['app-akros', ['akros', 'staff']]]) {
    const result = run(scope);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.trim().split('\n'), selected);
  }
  assert.notEqual(run('other').status, 0);
});

test('a slow or red regression suite never makes the delivery unverified, and only the dispatcher states an import', () => {
  const { e2e } = workflow.jobs;
  /** @type {{ env?: { AKROS_IMPORT_RUNNING?: string, AKROS_URL?: string }, 'timeout-minutes'?: number }[]} */
  const e2eSteps = e2e.steps;
  const suite = e2eSteps.find((step) => step.env?.AKROS_URL);
  assert.ok(suite?.env && suite['timeout-minutes']);
  assert.equal(e2e['continue-on-error'], true);
  assert.ok(suite['timeout-minutes'] < e2e['timeout-minutes'], 'the step fails before the job is cancelled');
  assert.equal(suite.env.AKROS_IMPORT_RUNNING, '${{ inputs.import_running }}');
  const { import_running: stated } = workflow.on.workflow_dispatch.inputs;
  assert.equal(stated.default, 'unknown');
  assert.deepEqual(stated.options, ['unknown', 'yes', 'no']);
});
