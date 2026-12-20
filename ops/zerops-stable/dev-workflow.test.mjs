import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Security and behaviour of the DEV delivery workflow, checked by running its shell steps or by properties no edit of the
// workflow's shape should break: which jobs hold secrets, where they may run, and what the guards refuse.
const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const text = readFileSync(new URL('../../.github/workflows/zerops-dev.yml', import.meta.url), 'utf8');
const workflow = parse(text);
const jobs = Object.entries(workflow.jobs);
const steps = jobs.flatMap(([, job]) => job.steps ?? []);
const shell = (step) => String(step.run ?? '');
const secretsOf = (value) => [...JSON.stringify(value).matchAll(/secrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);
const origins = {
  shell: 'https://ontos.web-revolution.cz',
  storefront: 'https://ontos-akros.web-revolution.cz',
  shop: 'https://ontos-shop.web-revolution.cz',
  n1: 'https://ontos-n1.web-revolution.cz',
};
const DEV_PROJECT = 'TMULOfPyTFWAKabzFcvANQ';
const STABLE_PROJECT = 't1ljmn3DRDafgi8AuPvhdQ';

/** Runs a workflow step's shell in a scratch directory with `node` replaced by a recorder; returns what it did. */
function runStep(step, env, { setup } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ontos-dev-step-'));
  try {
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'node'), `#!/bin/sh\necho "$@" >>"${directory}/node-calls"\n`);
    chmodSync(join(bin, 'node'), 0o755);
    const temp = join(directory, 'runner');
    mkdirSync(temp);
    setup?.(directory);
    const result = spawnSync('bash', ['-c', step.run], {
      cwd: directory,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        TAG: 'sales-stable/2026-11-27',
        RUNNER_TEMP: temp,
        GITHUB_ENV: join(directory, 'github-env'),
        GITHUB_OUTPUT: join(directory, 'github-output'),
        GITHUB_STEP_SUMMARY: join(directory, 'summary'),
        ...env,
      },
    });
    const read = (name) => (existsSync(join(directory, name)) ? readFileSync(join(directory, name), 'utf8') : '');
    return { ...result, nodeCalls: read('node-calls'), output: read('github-output'), directory };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('a job that holds secrets runs only for demo/sales-crm, directly or through the job it needs', () => {
  const onDemo = (name) => {
    const job = workflow.jobs[name];
    return /refs\/heads\/demo\/sales-crm/u.test(String(job.if)) || [job.needs ?? []].flat().some(onDemo);
  };
  const holders = jobs.filter(([, job]) => secretsOf(job).length > 0 || job.environment);
  assert.ok(holders.length > 0);
  for (const [name, job] of holders) {
    assert.doesNotMatch(String(job.if), /always\(|!cancelled\(/u, `${name} may not override a skipped dependency`);
    assert.ok(onDemo(name), `${name} holds secrets but is not gated to demo/sales-crm`);
  }
});

test('credentials reach only sales-stable jobs, through env, and never shell source, action inputs or the build', () => {
  for (const [name, job] of jobs) {
    if (secretsOf(job).length > 0) assert.equal(job.environment?.name, 'sales-stable', name);
  }
  for (const step of steps) {
    assert.doesNotMatch(shell(step), /\$\{\{/u, `${step.name}: an expression interpolated into shell is injectable`);
    assert.deepEqual(secretsOf(step.with ?? {}), [], step.name);
  }
  assert.doesNotMatch(JSON.stringify(workflow.jobs.build), /ZEROPS_TOKEN|CLOUDFLARE_API_TOKEN/u);
  assert.doesNotMatch(text, /set -x/u, 'tracing prints expanded secrets');
  assert.ok(Object.values(workflow.permissions).every((level) => level === 'read' || level === 'none'));
  for (const step of steps) {
    if (step.uses && !step.uses.startsWith('./')) assert.match(step.uses, /@[0-9a-f]{40}$/u, `${step.uses} is not pinned to a commit`);
  }
});

test('a runner always clears the project VPN key it joined with, even when the install failed', () => {
  const clears = steps.filter((step) => shell(step).includes('vpn clear'));
  assert.ok(clears.length > 0);
  for (const step of clears) assert.match(step.if ?? '', /^always\(\)/u, step.name);
});

test('the release packages the build uploads are the ones the deploy downloads', () => {
  const upload = jobs.flatMap(([, job]) => job.steps ?? []).find((step) => step.uses?.startsWith('actions/upload-artifact@') && step.with?.name?.startsWith('sales-stable-release'));
  const download = steps.find((step) => step.uses?.startsWith('actions/download-artifact@') && step.with?.name?.startsWith('sales-stable-release'));
  assert.ok(upload && download);
  assert.equal(upload.with.name, download.with.name);
});

test('the AKROS regression job reads only its own credentials and DEV extra accounts, never deploy secrets, and records no traces', () => {
  const suites = jobs.filter(([, job]) => secretsOf(job).some((name) => name.startsWith('AKROS_E2E_')));
  assert.ok(suites.length > 0);
  for (const [name, job] of suites) {
    for (const secret of secretsOf(job)) {
      assert.ok(secret.startsWith('AKROS_E2E_') || secret === 'DEV_EXTRA_ACCOUNTS_JSON', `${name} receives ${secret}`);
    }
  }
  // A trace or video of the sign-in would record the typed password into an uploaded artifact.
  const config = readFileSync(new URL('../../app/e2e/akros/e2e.config.ts', import.meta.url), 'utf8');
  assert.match(config, /video:\s*'off'/u);
  assert.match(config, /trace:\s*'off'/u);
});

test('the staff password the DEV suite reads is the AKROS member entry of eshop@akros.demo, once, and never reaches a log', () => {
  const collect = steps.find((step) => step.env?.AKROS_E2E_CUSTOMER_EMAIL !== undefined && step.env?.DEV_EXTRA_ACCOUNTS_JSON !== undefined);
  assert.ok(collect, 'the step that collects the suite credentials');
  const directory = mkdtempSync(join(tmpdir(), 'ontos-dev-e2e-credentials-'));
  let calls = 0;
  try {
    const extras = (accounts) => JSON.stringify({ members: { akros: accounts, n1: [{ email: 'eshop@akros.demo', password: 'wrong-tenant' }] } });
    const collectWith = (extraAccounts, customer = { email: 'c@example.com', password: 'customer-password' }) => {
      const output = join(directory, `output-${++calls}`);
      const result = spawnSync('bash', ['-c', collect.run], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: directory,
          GITHUB_OUTPUT: output,
          DEV_EXTRA_ACCOUNTS_JSON: extraAccounts,
          AKROS_E2E_CUSTOMER_EMAIL: customer.email,
          AKROS_E2E_CUSTOMER_PASSWORD: customer.password,
        },
      });
      return { ...result, password: readFileSync(join(directory, 'akros-staff-password'), 'utf8'), output: readFileSync(output, 'utf8') };
    };
    const found = collectWith(extras([{ email: 'ESHOP@akros.demo', password: 'staff-password' }, { email: 'expedice@akros.demo', password: 'other' }]));
    assert.equal(found.password, 'staff-password\n');
    assert.equal(found.output, 'missing=\n');
    assert.doesNotMatch(found.stdout + found.stderr, /staff-password|customer-password/u);
    const absent = collectWith(extras([{ email: 'expedice@akros.demo', password: 'other' }]), { email: '', password: '' });
    assert.equal(absent.password, '');
    assert.equal(absent.output, 'missing=eshop@akros.demo AKROS_E2E_CUSTOMER_EMAIL AKROS_E2E_CUSTOMER_PASSWORD\n');
    const twice = collectWith(extras([{ email: 'eshop@akros.demo', password: 'secret-one-xyz' }, { email: 'eshop@akros.demo', password: 'secret-two-xyz' }]));
    assert.equal(twice.password, '');
    assert.match(twice.output, /^missing=eshop@akros\.demo\b/u);
    assert.doesNotMatch(twice.stdout + twice.stderr, /secret-(one|two)-xyz/u);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

// Run the actual pin shell with local command doubles: no repository writes, commits, network or credentials.
const pin = steps.find((step) => step.id === 'pin');
function runPin(overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ontos-dev-workflow-test-'));
  const sha = 'a'.repeat(40);
  const tag = 'sales-stable/2026-11-27';
  const doubles = `
    git() {
      case "$1" in
        rev-parse)
          case "\${@: -1}" in
            "$PUSH_SHA^{commit}") printf '%s\\n' "$PUSH_SHA" ;;
            "refs/tags/$TEST_TAG^{commit}") printf '%s\\n' "$TAG_SHA" ;;
            *) echo 'unexpected or moving git ref' >&2; return 90 ;;
          esac ;;
        for-each-ref) printf '%s\\n' "$TEST_TAG" ;;
        *) echo 'unexpected git mutation' >&2; return 91 ;;
      esac
    }
    node() { printf '{"published":%s}\\n' "$PUBLISHED"; }
  `;
  try {
    const result = spawnSync('bash', ['-c', `${doubles}\n${pin.run}`], {
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT_NAME: 'push', REF: sha, PUSH_SHA: sha, MODE: 'deploy',
        TEST_TAG: tag, TAG_SHA: sha, PUBLISHED: 'true',
        RUNNER_TEMP: directory, GITHUB_OUTPUT: join(directory, 'output'), GITHUB_STEP_SUMMARY: join(directory, 'summary'),
        ...overrides,
      },
    });
    result.output = existsSync(join(directory, 'output')) ? readFileSync(join(directory, 'output'), 'utf8') : '';
    return result;
  } finally {
    // directory is the exact path returned by mkdtempSync above, never a derived deletion target.
    rmSync(directory, { recursive: true, force: true });
  }
}

test('queued push pins the event SHA, not a moving branch or ambiguous origin ref', () => {
  const result = runPin();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /tag=sales-stable\/2026-11-27/u);
  assert.match(result.output, new RegExp(`sha=${'a'.repeat(40)}`, 'u'));
});

test('pin fails closed for a mismatching tag, unpublished tag, or non-SHA push ref', () => {
  for (const overrides of [
    { TAG_SHA: 'b'.repeat(40) },
    { PUBLISHED: 'false' },
    { REF: 'demo/sales-crm' },
  ]) {
    const result = runPin(overrides);
    assert.notEqual(result.status, 0, JSON.stringify(overrides));
    assert.doesNotMatch(result.output, /^sha=/mu);
  }
});

test('every step that loads the config accepts only the DEV project and exact DEV origins, before any operation runs', () => {
  const guards = steps.filter((step) => step.env?.STABLE_CONFIG_JSON !== undefined && /jq -e/u.test(shell(step)));
  assert.ok(guards.length > 0, 'a step that guards the config');
  const valid = { schemaVersion: 1, projectId: DEV_PROJECT, origins };
  const invalid = [
    {},
    { ...valid, projectId: STABLE_PROJECT },
    { ...valid, projectId: 'some-other-project' },
    { ...valid, schemaVersion: 2 },
    { ...valid, origins: null },
    { ...valid, origins: { ...origins, extra: 'https://ontos-stage.web-revolution.cz' } },
    ...Object.keys(origins).flatMap((key) => [
      { ...valid, origins: { ...origins, [key]: 'https://ontos-stage.web-revolution.cz' } },
      { ...valid, origins: { ...origins, [key]: 'https://foreign.example.com' } },
      { ...valid, origins: { ...origins, [key]: null } },
      { ...valid, origins: Object.fromEntries(Object.entries(origins).filter(([name]) => name !== key)) },
    ]),
  ];
  for (const guard of guards) {
    const accepted = runStep(guard, { STABLE_CONFIG_JSON: JSON.stringify(valid) });
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.notEqual(accepted.nodeCalls, '', 'the accepted config reaches the operation');
    for (const value of invalid) {
      const refused = runStep(guard, { STABLE_CONFIG_JSON: JSON.stringify(value) });
      assert.notEqual(refused.status, 0, JSON.stringify(value));
      assert.equal(refused.nodeCalls, '', `an operation ran for ${JSON.stringify(value)}`);
    }
    const missing = runStep(guard, { STABLE_CONFIG_JSON: '' });
    assert.notEqual(missing.status, 0);
    assert.equal(missing.nodeCalls, '');
  }
});

test('the access modes are dispatch-only DEV jobs in the delivery queue, with only the config and the Zerops token', () => {
  const options = workflow.on.workflow_dispatch.inputs.mode.options;
  for (const mode of ['access-check', 'access-release']) {
    assert.ok(options.includes(mode), mode);
    assert.ok(!mode.startsWith('accounts'), mode);
  }
  assert.ok(workflow.concurrency.group.includes("startsWith(inputs.mode, 'accounts')"));
  assert.ok(workflow.concurrency.group.includes('zerops-dev-delivery'));
  const job = workflow.jobs.access;
  assert.ok(job, 'the access job');
  assert.ok(String(job.if).includes('refs/heads/demo/sales-crm'));
  assert.ok(String(job.if).includes("github.event_name == 'workflow_dispatch'"));
  assert.deepEqual([...new Set(secretsOf(job))].sort(), ['STABLE_CONFIG_JSON', 'ZEROPS_TOKEN']);
  const checkout = job.steps.find((step) => String(step.uses ?? '').startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0);
  assert.equal(checkout.with['persist-credentials'], false);
});

test('access-check only checks, access-release applies, field paths come first, and failed history stops publication', () => {
  const step = workflow.jobs.access.steps.find((candidate) => shell(candidate).includes('access-history'));
  assert.ok(step, 'the step that checks or publishes the access catalog');

  const check = runStep(step, { MODE: 'access-check', STABLE_CONFIG: '/cfg.json' });
  assert.equal(check.status, 0, check.stderr);
  const checkLines = check.nodeCalls.trim().split('\n');
  assert.equal(checkLines.length, 2);
  // The field paths of earlier releases first: until they are recorded every read with field groups of their
  // parents answers 503, and the publication compares the earlier releases as reviewed.
  assert.match(checkLines[0], /^ops\/zerops-stable\/gha-bootstrap\.mjs access-history --config \/cfg\.json --catalogs \S+\/runner\/catalogs$/u);
  assert.equal(checkLines[1], 'ops/zerops-stable/gha-bootstrap.mjs access-release --config /cfg.json');
  for (const line of checkLines) assert.ok(!line.includes('--apply'), line);

  const apply = runStep(step, { MODE: 'access-release', STABLE_CONFIG: '/cfg.json' });
  assert.equal(apply.status, 0, apply.stderr);
  const applyLines = apply.nodeCalls.trim().split('\n');
  assert.equal(applyLines.length, 2);
  for (const line of applyLines) assert.ok(line.endsWith(' --apply'), line);

  for (const phase of ['access-history', 'access-release']) {
    const failing = runStep(step, { MODE: 'access-release', STABLE_CONFIG: '/cfg.json' }, {
      setup: (directory) => {
        writeFileSync(join(directory, 'bin', 'node'), `#!/bin/sh\necho "$@" >>"${directory}/node-calls"\n[ "$2" = ${phase} ] && exit 3\nexit 0\n`);
        chmodSync(join(directory, 'bin', 'node'), 0o755);
      },
    });
    assert.notEqual(failing.status, 0, phase);
    assert.deepEqual(failing.nodeCalls.trim().split('\n').map((line) => line.split(' ')[1]),
      phase === 'access-history' ? ['access-history'] : ['access-history', 'access-release']);
  }
});

test('a delivery runs the access catalog step first once DEV serves the release, before any step that calls a governed API', () => {
  const deploy = workflow.jobs.deploy.steps;
  const at = (predicate, what) => {
    const index = deploy.findIndex(predicate);
    assert.ok(index >= 0, what);
    return index;
  };
  const served = at((step) => shell(step).includes('deploy.mjs verify'), 'the first verify that DEV serves the release');
  const catalogs = at((step) => shell(step).includes("'refs/tags/sales-stable/'"), 'the release catalog collection');
  const access = at((step) => shell(step).includes('access-history') && shell(step).includes('access-release'), 'the access catalog step');
  // The same step the access modes repeat on the serving release, applied.
  assert.equal(deploy[access].run, workflow.jobs.access.steps.find((step) => shell(step).includes('access-history')).run);
  assert.equal(deploy[access].env.MODE, 'access-release');
  assert.equal(deploy[access].if, undefined);
  assert.ok(served < catalogs && catalogs < access, 'verify, catalogs, access step');
  // Nothing between the proof that DEV serves the release and the access step.
  assert.equal(access - served, 2);
  // Every step that calls a governed API of the release comes after it.
  const governed = deploy.flatMap((step, index) =>
    /commerce-portal|address-reader|after-app/u.test(shell(step)) ? [[step.name, index]] : [],
  );
  assert.deepEqual(
    governed.filter(([name]) => !name.startsWith('Bootstrap the project after')).map(([name, index]) => [name, index > access]),
    [
      ['Reconcile the Commerce portal', true],
      ['Add the missing Search address reader key', true],
    ],
  );
  const run = runStep(deploy[access], { ...deploy[access].env, STABLE_CONFIG: '/cfg.json' });
  assert.equal(run.status, 0, run.stderr);
  const calls = run.nodeCalls.trim().split('\n');
  assert.match(calls[0], /access-history --config \/cfg\.json --catalogs \S+ --apply$/u);
  assert.equal(calls[1], 'ops/zerops-stable/gha-bootstrap.mjs access-release --config /cfg.json --apply');
});

test('the build refuses release packages that contain credential files or the config itself', () => {
  const refuse = steps.find((step) => step.env?.RELEASE_DIR !== undefined && step.env?.STABLE_CONFIG_JSON !== undefined);
  assert.ok(refuse, 'the step that scans the release packages');
  const config = JSON.stringify({ schemaVersion: 1, projectId: DEV_PROJECT, origins });
  const scan = (files) => {
    const directory = mkdtempSync(join(tmpdir(), 'ontos-dev-release-'));
    try {
      for (const [name, content] of Object.entries(files)) writeFileSync(join(directory, name), content);
      return spawnSync('bash', ['-c', refuse.run], { encoding: 'utf8', env: { PATH: process.env.PATH, RELEASE_DIR: directory, STABLE_CONFIG_JSON: config } }).status;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  assert.equal(scan({ 'app.tar.gz': 'packaged code' }), 0);
  assert.notEqual(scan({ '.env': 'TOKEN=1' }), 0);
  assert.notEqual(scan({ 'id_ed25519': 'private key' }), 0);
  assert.notEqual(scan({ 'manifest.json': `${config}\n` }), 0);
});

test('the access job collects each distinct release catalog once, oldest first, and prints none of it', () => {
  const collect = workflow.jobs.access.steps.find((step) => step.name === 'Collect the access catalog of every release');
  assert.ok(collect, 'the step that collects the release catalogs');
  const git = (cwd, args, date) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result;
  };
  const root = mkdtempSync(join(tmpdir(), 'ontos-dev-catalogs-'));
  try {
    const repo = join(root, 'repo');
    const runner = join(root, 'runner');
    const summary = join(root, 'summary');
    mkdirSync(repo);
    mkdirSync(runner);
    git(repo, ['init', '-q'], '2026-01-01T00:00:00Z');
    const release = (tag, content, date) => {
      if (content === undefined) rmSync(join(repo, 'app/topology/authorization-catalog.json'), { force: true });
      else {
        mkdirSync(join(repo, 'app/topology'), { recursive: true });
        writeFileSync(join(repo, 'app/topology/authorization-catalog.json'), content);
      }
      // Every commit differs so each release has its own commit, even when the catalogs repeat.
      writeFileSync(join(repo, 'n.txt'), `${date}\n`);
      git(repo, ['add', '-A'], date);
      git(repo, ['commit', '-q', '-m', tag], date);
      git(repo, ['tag', '-a', '-m', tag, tag], date);
    };
    const A = '{"catalog":"marker-A"}\n';
    const B = '{"catalog":"marker-B"}\n';
    release('sales-stable/2026-01-01', A, '2026-01-01T00:00:00Z');
    release('sales-stable/2026-01-02', A, '2026-01-02T00:00:00Z');
    release('sales-stable/2026-01-03', undefined, '2026-01-03T00:00:00Z');
    release('sales-stable/2026-01-04', B, '2026-01-04T00:00:00Z');
    release('sales-stable/2026-01-05', A, '2026-01-05T00:00:00Z');
    release('other/2026-01-06', '{"catalog":"marker-C"}\n', '2026-01-06T00:00:00Z');
    const result = spawnSync('bash', ['-c', collect.run], {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, RUNNER_TEMP: runner, GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(result.status, 0, result.stderr);
    const catalogs = join(runner, 'catalogs');
    assert.deepEqual(readdirSync(catalogs).sort(), ['0001.json', '0002.json']);
    assert.equal(readFileSync(join(catalogs, '0001.json'), 'utf8'), A);
    assert.equal(readFileSync(join(catalogs, '0002.json'), 'utf8'), B);
    assert.doesNotMatch(result.stdout + result.stderr, /marker-/u);
    assert.match(readFileSync(summary, 'utf8'), /Distinct release catalogs: 2/u);

    const bare = join(root, 'bare');
    mkdirSync(bare);
    git(bare, ['init', '-q'], '2026-02-01T00:00:00Z');
    writeFileSync(join(bare, 'n.txt'), 'no catalog\n');
    git(bare, ['add', '-A'], '2026-02-01T00:00:00Z');
    git(bare, ['commit', '-q', '-m', 'no catalog'], '2026-02-01T00:00:00Z');
    git(bare, ['tag', '-a', '-m', 'sales-stable/2026-02-01', 'sales-stable/2026-02-01'], '2026-02-01T00:00:00Z');
    const runnerBare = join(root, 'runner-bare');
    mkdirSync(runnerBare);
    const missing = spawnSync('bash', ['-c', collect.run], {
      cwd: bare,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, RUNNER_TEMP: runnerBare, GITHUB_STEP_SUMMARY: join(root, 'summary-missing') },
    });
    assert.notEqual(missing.status, 0);
    const empty = join(runnerBare, 'catalogs');
    assert.ok(!existsSync(empty) || readdirSync(empty).length === 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the deploy verifies DEV again after the address reader key restarts the app', () => {
  const deploySteps = workflow.jobs.deploy.steps;
  const i = deploySteps.findIndex((step) => shell(step).includes('demo-storefront.mjs address-reader'));
  assert.ok(i >= 0, 'the deploy has an address reader step');
  const verification = deploySteps.find((step) => step.name === 'Verify DEV runs the release');
  assert.equal(deploySteps[i + 1].run, verification.run);
  assert.equal(deploySteps[i + 1].if, deploySteps[i].if);
});

test('the dead-delivery mode is a dispatch-only DEV job in the delivery queue, with only the config and the Zerops token', () => {
  assert.ok(workflow.on.workflow_dispatch.inputs.mode.options.includes('outbox-dead-delivery'));
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.action.options, ['redrive', 'release']);
  assert.ok(workflow.concurrency.group.includes('zerops-dev-delivery'));
  const job = workflow.jobs['outbox-dead-delivery'];
  assert.ok(job, 'the outbox-dead-delivery job');
  assert.ok(String(job.if).includes('refs/heads/demo/sales-crm'));
  assert.ok(String(job.if).includes("github.event_name == 'workflow_dispatch'"));
  assert.ok(String(job.if).includes("inputs.mode == 'outbox-dead-delivery'"));
  assert.deepEqual([...new Set(secretsOf(job))].sort(), ['STABLE_CONFIG_JSON', 'ZEROPS_TOKEN']);
  // The checked inputs come first: nothing is installed, configured or joined before they pass.
  assert.equal(job.steps[1].name, 'Check the delivery to resolve');
  assert.deepEqual(secretsOf(job.steps[1]), []);
});

const DEAD_DELIVERY = {
  ACTION: 'release',
  MESSAGE_ID: '510a39db-7124-4bda-8e18-b26fb8c1c982',
  REASON: 'Search continuation killed by the install migrations',
  TENANT_ID: '3f3bacd0-8dc8-4228-820a-5b245f15c8c0',
  WORKER_KEY: 'commerce.search.run-search-projection-work',
};

test('the dead-delivery inputs are checked on the runner before use, and only ids and the action are printed', () => {
  const check = workflow.jobs['outbox-dead-delivery'].steps.find((step) => step.name === 'Check the delivery to resolve');
  const accepted = runStep(check, DEAD_DELIVERY);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.doesNotMatch(accepted.stdout, /Search continuation/u);
  const refused = [
    { ACTION: 'list' },
    { ACTION: '' },
    { TENANT_ID: '3F3BACD0-8DC8-4228-820A-5B245F15C8C0' },
    { TENANT_ID: '' },
    { MESSAGE_ID: '510a39db-7124-4bda-8e18-b26fb8c1c982; rm -rf /' },
    { WORKER_KEY: 'Commerce.Search' },
    { WORKER_KEY: '$(id)' },
    { REASON: '' },
    { REASON: 'two\nlines' },
    { REASON: 'x'.repeat(501) },
  ];
  for (const change of refused) {
    const result = runStep(check, { ...DEAD_DELIVERY, ...change });
    assert.notEqual(result.status, 0, JSON.stringify(change));
  }
});

test('the dead-delivery mode runs exactly the audited tool wrapper for the one delivery, with the dispatcher as operator', () => {
  const resolve = workflow.jobs['outbox-dead-delivery'].steps.find((step) => shell(step).includes('outbox-dead-delivery.mjs'));
  assert.equal(resolve.env.OPERATOR, 'github:${{ github.actor }} (Zerops Dev Deploy outbox-dead-delivery)');
  const result = runStep(resolve, { ...DEAD_DELIVERY, OPERATOR: 'github:dispatcher', STABLE_CONFIG: '/cfg.json' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.nodeCalls.trim(),
    'ops/zerops-dev/outbox-dead-delivery.mjs --config /cfg.json --action release --tenant-id 3f3bacd0-8dc8-4228-820a-5b245f15c8c0 --message-id 510a39db-7124-4bda-8e18-b26fb8c1c982 --worker-key commerce.search.run-search-projection-work --operator github:dispatcher --reason Search continuation killed by the install migrations',
  );
});

test('resume only runs the existing delivery tail for the exact serving DEV tag', () => {
  const { pin, resume, deploy } = workflow.jobs;
  assert.equal(resume.needs, 'pin');
  assert.match(pin.if, /inputs.mode == 'resume'/u);
  const branch = runStep(pin.steps.find((step) => step.id === 'pin'), { MODE: 'resume', REF: 'demo/sales-crm' });
  assert.notEqual(branch.status, 0);
  assert.match(branch.stdout, /pinned release/u);
  const [checkout, install, config, verify, catalog, vpn, collect, history, portal, reader, ...tail] = resume.steps;
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.equal(install.uses, './.github/actions/install-app');
  const stable = runStep(config, { STABLE_CONFIG_JSON: JSON.stringify({ schemaVersion: 1, projectId: STABLE_PROJECT, origins }) });
  assert.notEqual(stable.status, 0);
  assert.equal(stable.nodeCalls, '');
  const SHA = 'a'.repeat(40);
  const tag = 'sales-stable/2026-11-27';
  for (const [commit, liveTag, status] of [[SHA, tag, 0], ['b'.repeat(40), tag, 1], [SHA, `${tag}-2`, 1]]) {
    const result = runStep(verify, { SHA, STABLE_CONFIG: '/cfg.json' }, {
      setup(directory) {
        writeFileSync(join(directory, 'bin/node'), `#!/bin/sh\necho '{"commit":"${commit}","tag":"${liveTag}"}'\n`);
      },
    });
    assert.equal(result.status, status, result.stderr);
  }
  assert.equal(resume.env.DEV_RESUME, 'apply');
  assert.equal(catalog.env.SHA, '${{ needs.pin.outputs.sha }}');
  assert.match(shell(catalog), /git cat-file blob "\$SHA:app\/topology\/authorization-catalog.json"/u);
  assert.match(shell(history), /access-history/u);
  for (const check of [history, portal, reader]) assert.doesNotMatch(shell(check), /--apply/u);
  for (const check of [portal, reader]) assert.match(shell(check), /^DEV_RESUME=check /u);
  assert.equal(vpn.id, 'vpn');
  const start = deploy.steps.findIndex((step) => shell(step).includes('git for-each-ref'));
  assert.deepEqual([collect, ...tail].map(shell), deploy.steps.slice(start).map(shell));
  assert.equal(tail[0].env.MODE, 'access-release');
});
