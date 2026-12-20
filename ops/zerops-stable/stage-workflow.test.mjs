import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Behaviour of the STABLE workflow (.github/workflows/zerops-stage.yml), checked by running its shell steps with the
// runner's tools replaced by recorders.
const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const workflow = parse(readFileSync(new URL('../../.github/workflows/zerops-stage.yml', import.meta.url), 'utf8'));
const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);

/** Runs a step's shell under strict Bash in a scratch directory; `tools` are scripts put first on PATH. */
const runStep = (step, env, tools = {}) => {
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
    const result = spawnSync('bash', ['-c', step.run], {
      cwd: directory,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: join(directory, 'github-output'),
        GITHUB_STEP_SUMMARY: join(directory, 'summary'),
        RUNNER_TEMP: runner,
        SCRATCH: directory,
        ...env,
      },
    });
    const read = (name) => (existsSync(join(directory, name)) ? readFileSync(join(directory, name), 'utf8') : '');
    return { ...result, calls: read('calls'), summary: read('summary') };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

/** zcli, sudo and mktemp as the VPN join calls them; db18 resolves on the `resolvesAt`-th lookup (0: never). */
const vpnTools = (resolvesAt) => ({
  getent: `n=$(($(cat "$SCRATCH/lookups" 2>/dev/null || echo 0) + 1)); echo "$n" >"$SCRATCH/lookups"; echo "getent $*" >>"$SCRATCH/calls"; [ ${String(resolvesAt)} -gt 0 ] && [ "$n" -ge ${String(resolvesAt)} ]`,
  mktemp: 'mkdir -p "$SCRATCH/vpn-state" && echo "$SCRATCH/vpn-state"',
  node: 'echo "$SCRATCH/bin/zcli"',
  sleep: ':',
  sudo: 'echo "sudo $*" >>"$SCRATCH/calls"',
  zcli: ':',
});

test('every STABLE VPN join ends only when db18 resolves, and gives up after 30 s', () => {
  const joins = steps.filter((step) => String(step.run ?? '').includes(' vpn up '));
  assert.ok(joins.length >= 2, 'the delivery joins the VPN for the logins and for the Commerce portal');
  for (const join of joins) {
    const env = { ZEROPS_PROJECT_ID: 't1ljmn3DRDafgi8AuPvhdQ', ZEROPS_TOKEN: 'token' };
    const resolved = runStep(join, env, vpnTools(3));
    assert.equal(resolved.status, 0, `${join.name}: ${resolved.stderr}`);
    assert.match(
      resolved.calls,
      /^sudo .* vpn up --project-id t1ljmn3DRDafgi8AuPvhdQ --mtu 1350\n(getent hosts db18\n){3}$/u,
    );
    const unresolved = runStep(join, env, vpnTools(0));
    assert.notEqual(unresolved.status, 0, join.name);
    assert.equal(unresolved.calls.match(/getent hosts db18/gu)?.length, 60, join.name);
    assert.match(unresolved.stderr, /db18 did not resolve within 30 s/u);
  }
});

const mode = workflow.jobs['outbox-dead-delivery'];
const named = (name) => mode.steps.find((step) => step.name === name);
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
  assert.match(deliver.if, /\) && inputs\.mode == 'deliver'$/u);
  assert.equal(mode.if, deliver.if.replace("inputs.mode == 'deliver'", "inputs.mode == 'outbox-dead-delivery'"));
  assert.deepEqual(mode.concurrency, deliver.concurrency);
  assert.deepEqual(mode.environment, deliver.environment);
  assert.deepEqual(mode.permissions, { contents: 'read' });
  assert.deepEqual([...new Set(secretsOf(mode))], ['ZEROPS_TOKEN']);
  assert.deepEqual([...new Set(varsOf(mode))].sort(), ['ZEROPS_APP_SERVICE_ID', 'ZEROPS_PROJECT_ID']);
  // The project guard is the delivery's own, and the checked inputs, the trunk and the guard come before anything else.
  const guard = deliver.steps.find((step) => step.env?.EXPECTED_PROJECT);
  assert.deepEqual(named(guard.name), guard);
  assert.deepEqual(
    mode.steps.slice(0, 3).map((step) => step.name),
    ['Check the operator request', 'Require the dispatched commit on demo/sales-crm', guard.name],
  );
  assert.deepEqual(secretsOf(mode.steps.slice(0, 3)), []);
  // No input is ever interpolated into a shell line; each reaches it through env.
  for (const step of mode.steps) assert.doesNotMatch(String(step.run ?? ''), /\$\{\{/u, step.name);
  assert.doesNotMatch(JSON.stringify(mode), /redrive/u);
});

test('the operator request is checked on the runner before anything connects', () => {
  const check = named('Check the operator request');
  for (const accepted of [REQUEST, LIST]) {
    const result = runStep(check, accepted);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(`${result.stdout}${result.summary}`, /old release/u);
  }
  assert.match(
    runStep(check, REQUEST).summary,
    /Action: release\n- Operator: github:release-manager\n- Tenant: 3f3bacd0/u,
  );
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
  const run = named('Run the tool on the app container');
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
  const names = mode.steps.map((step) => step.name);
  assert.ok(names.indexOf('Join the STABLE project VPN') < names.indexOf(run.name));
  assert.equal(mode.steps.at(-1).if, "always() && steps.vpn.outputs.state-directory != ''");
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
  const markets = deliverAt('Verify the B2C markets response for each STABLE storefront');
  assert.deepEqual([served, catalogs, vpn, access, portal], [served, served + 1, served + 2, served + 3, served + 4]);
  assert.ok(access < markets);
  const step = deliver.steps[access];
  assert.equal(step.run, 'mise exec -- node ops/zerops-stable/stage-access-release.mjs --catalogs "$RUNNER_TEMP/catalogs"');
  for (const index of [catalogs, access]) {
    assert.equal(deliver.steps[index].if, "steps.head.outputs.current == 'true' && steps.plan.outputs.app == 'true'");
    assert.ok(!deliver.steps[index]['continue-on-error']);
  }
  assert.deepEqual(Object.keys(step.env), ['ZEROPS_TOKEN']);
  // Nothing that calls a governed API of the release runs before it.
  for (const earlier of deliver.steps.slice(0, access)) {
    assert.ok(!/stage-commerce-portal|stage-markets|access-release/u.test(String(earlier.run ?? '')), earlier.name);
  }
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
  assert.match(result.summary, /Distinct release catalogs: 3/u);
  const none = runStep(step, { GITHUB_REPOSITORY: 'owner/repo', GH_TOKEN: 'token' }, { gh: 'exit 0' });
  assert.notEqual(none.status, 0);
});
