import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const sha = 'a'.repeat(40);

function release(t, options = {}) {
  const { resume = true, target = 'candidate/test', review, ...envOptions } = options;
  const root = mkdtempSync(join(tmpdir(), 'release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'ops/zerops-stable'), { recursive: true });
  mkdirSync(join(root, 'app/scripts/ci'), { recursive: true });
  copyFileSync(new URL('release.sh', import.meta.url), join(root, 'ops/zerops-stable/release.sh'));
  const stub = (name, source) => writeFileSync(join(root, name), source, { mode: 0o755 });

  stub(
    'app/scripts/ci/commit-proof.sh',
    `#!/bin/bash
{ printf '%s\\0' "commit-proof" "$1" "$RELEASE_SHA" "$PROOF"; printf '\\0'; } >>calls
[[ $1 == require-full && $RELEASE_SHA == "\${EXPECT_PROOF_SHA:-$SHA}" && $PROOF == full ]]
`,
  );
  stub(
    'git',
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync('calls', ['git', ...args].join('\\0') + '\\0\\0');
const env = process.env;
const read = (name, fallback) => fs.existsSync(name) ? fs.readFileSync(name, 'utf8').trim() : fallback;
const write = (name, value) => fs.writeFileSync(name, value);
const all = args.join(' ');
if (args[0] === 'fetch') process.exit(0);
if (args[0] === 'symbolic-ref') { console.log(env.CURRENT_BRANCH ?? 'candidate/test'); process.exit(0); }
if (args[0] === 'status') { console.log(env.LOCAL_DIRTY ?? ''); process.exit(0); }
if (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args.includes('--quiet'))) {
  console.log(read('rebased', env.SHA));
  process.exit(0);
}
if (args[0] === 'rebase') {
  if (env.REBASE_CONFLICT === '1') process.exit(1);
  write('rebased', env.NEW_SHA ?? env.SHA);
  process.exit(0);
}
if (args[0] === 'push') {
  if (all.includes(':refs/heads/demo/sales-crm')) {
    if (env.PUSH === '1') process.exit(1);
    const ref = args.find((arg) => arg.endsWith(':refs/heads/demo/sales-crm'));
    const source = ref.split(':')[0];
    write('trunk-head', source.startsWith('refs/heads/') ? read('rebased', env.SHA) : source);
    process.exit(0);
  }
  if (all.includes('--force-with-lease') && all.includes(':refs/heads/candidate/test')) {
    write('rebased', env.NEW_SHA ?? env.SHA);
    process.exit(0);
  }
  process.exit(0);
}
if (args[0] === 'ls-remote') {
  const head = read('trunk-head', env.LS_REMOTE_HEAD ?? 'newer');
  write('trunk-head', head);
  console.log(head + '\\trefs/heads/demo/sales-crm');
  process.exit(0);
}
console.error('unexpected git ' + all);
process.exit(2);
`,
  );
  stub(
    'gh',
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync('calls', ['gh', ...args].join('\\0') + '\\0\\0');
const env = process.env;
const read = (name, fallback) => fs.existsSync(name) ? fs.readFileSync(name, 'utf8').trim() : fallback;
const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
const filter = args.at(-1) ?? '';
const all = args.join(' ');
if (args[0] === 'api') {
  if (endpoint.includes('/environments/stage-edge/deployment-branch-policies')) {
    console.log(JSON.stringify({branch_policies: [{type: 'branch', name: env.ALLOWED ?? 'candidate/test'},
      {type: 'tag', name: 'candidate/test'}]}));
    process.exit(0);
  }
  if (endpoint.endsWith('/workflows/zerops-stage.yml')) {
    console.log(env.STATE ?? 'disabled_manually');
    process.exit(0);
  }
  if (endpoint.includes('/workflows/zerops-stage.yml/runs')) {
    const runs = fs.existsSync('sent') ? env.AFTER_RUNS ?? env.RUNS : env.RUNS;
    console.log(JSON.stringify({workflow_runs: JSON.parse(runs ?? '[]')}));
    process.exit(0);
  }
  if (endpoint.includes('/jobs?per_page=1') && filter === '.total_count') {
    console.log(env.OTHER_JOBS ?? '0');
    process.exit(0);
  }
  if (endpoint.includes('/branches/candidate/test')) {
    console.log(read('rebased', env.SHA));
    process.exit(0);
  }
  if (endpoint.includes('/branches/demo/sales-crm')) {
    console.log(read('trunk-head', env.TRUNK_HEAD ?? 'trunk'));
    process.exit(0);
  }
  if (endpoint.includes('/compare/')) {
    const [base, head] = endpoint.split('/compare/')[1].split('...');
    let status = 'behind';
    if (base === head) status = 'identical';
    else if (head === env.SHA) {
      if (base === (env.TRUNK_HEAD ?? 'trunk') && env.POSITION) status = env.POSITION;
      else if (base === (env.AFTER_HEAD ?? 'newer') && env.AFTER) status = env.AFTER;
      else if (base === env.NEW_SHA && env.NEW_BEHIND) status = env.NEW_BEHIND;
    } else if (head === env.NEW_SHA && base === (env.TRUNK_HEAD ?? 'trunk')) {
      status = env.NEW_POSITION ?? 'ahead';
    }
    console.log(status);
    process.exit(0);
  }
  if (endpoint.includes('/workflows/') && endpoint.includes('/runs')) {
    console.log(env.PROOF_RUN ?? '1');
    process.exit(0);
  }
  if (endpoint.includes('/jobs')) {
    console.log(env.JOBS ?? '2');
    process.exit(0);
  }
  if (/\\/actions\\/runs\\/[^/]+$/.test(endpoint)) {
    if (filter === '.head_branch') console.log('candidate/test');
    else if (filter === '.head_sha') console.log(env.RELEASE_HEAD ?? env.SHA);
    else if (filter === '.status') console.log('completed');
    else console.log('completed/' + (env.VERDICT ?? 'success'));
    process.exit(0);
  }
  console.error('unexpected gh api ' + endpoint + ' ' + all);
  process.exit(2);
}
if (args[0] === 'workflow' && args[1] === 'run') {
  if (env.DISPATCH_ERROR) {
    console.error(env.DISPATCH_ERROR);
    process.exit(1);
  }
  fs.writeFileSync('sent', '1');
  console.log('https://example.org/actions/runs/2');
  process.exit(0);
}
if (args[0] === 'workflow' || args[0] === 'run') process.exit(0);
console.error('unexpected gh ' + all);
process.exit(2);
`,
  );

  writeFileSync(join(root, 'calls'), '');
  if (review !== undefined) writeFileSync(join(root, 'review.json'), review);
  const result = spawnSync(
    '/bin/bash',
    ['ops/zerops-stable/release.sh', ...(resume ? ['--resume'] : []),
      ...(review === undefined ? [] : ['--reviewed-transition', 'review.json']), target],
    {
      cwd: root,
      env: {
        PATH: `${root}:/usr/bin:/bin`,
        HOME: root,
        SHA: sha,
        RELEASE_HEAD: sha,
        VERDICT: 'success',
        JOBS: '2',
        PROOF: 'full',
        POSITION: 'behind',
        PUSH: '0',
        AFTER: 'behind',
        ...envOptions,
      },
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  assert.ifError(result.error);
  return {
    ...result,
    calls: readFileSync(join(root, 'calls'), 'utf8')
      .split('\0\0')
      .filter(Boolean)
      .map((call) => call.split('\0')),
  };
}

test('resume checks full proof and dispatches the candidate even after trunk advanced', (t) => {
  const result = release(t);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.calls.some(
      ([tool, action, proofSha, proof]) =>
        tool === 'commit-proof' && action === 'require-full' && proofSha === sha && proof === 'full',
    ),
  );
  assert.ok(!result.calls.some(([tool, action]) => tool === 'git' && action === 'push'));
  const requests = result.calls.filter(([tool, action]) => tool === 'gh' && action === 'api');
  assert.ok(requests.every(([, , endpoint]) => endpoint !== undefined && !endpoint.includes('/workflows/ultramodern') && !endpoint.includes('/contents/')));
  const workflows = result.calls.filter(([tool, command]) => tool === 'gh' && command === 'workflow');
  const dispatches = workflows.filter((args) => args[2] === 'run');
  assert.equal(dispatches.length, 1);
  const [dispatch] = dispatches;
  assert.equal(dispatch[3], 'zerops-stage.yml');
  assert.equal(dispatch[dispatch.indexOf('--ref') + 1], 'candidate/test');
  assert.equal(dispatch[dispatch.indexOf('-f') + 1], `sha=${sha}`);
  assert.deepEqual(workflows.at(-1).slice(2, 4), ['disable', 'zerops-stage.yml']);
});

test('only an exact proven trunk SHA can resume with independently reviewed evidence', (t) => {
  const review = JSON.stringify({
    approvedRevision: '1'.repeat(64), predecessorDigest: '2'.repeat(64), successorDigest: '3'.repeat(64),
    missingFromBuild: ['unserved.module.read'],
  });
  const result = release(t, { review, target: sha, TRUNK_HEAD: sha });
  assert.equal(result.status, 0, result.stderr);
  const dispatch = result.calls.filter(([tool, command, action]) =>
    tool === 'gh' && command === 'workflow' && action === 'run');
  assert.equal(dispatch.length, 1);
  assert.equal(dispatch[0][dispatch[0].indexOf('--ref') + 1], 'candidate/test');
  assert.deepEqual(dispatch[0].slice(-4), ['-f', `sha=${sha}`, '-f', `reviewed_transition=${review}`]);
  for (const options of [{ target: 'candidate/test' }, { resume: false }, { POSITION: 'ahead' },
    { PROOF: 'narrow' }, { review: '{}' }, { review: `${review}\n${review}` }]) {
    const refused = release(t, { review, target: sha, ...options });
    assert.notEqual(refused.status, 0);
    assert.ok(!refused.calls.some(([tool, command]) => tool === 'git' || command === 'workflow'));
  }
});

test('a refused stage dispatch reports the GitHub diagnostic and disables the workflow without retrying', (t) => {
  const result = release(t, { DISPATCH_ERROR: 'HTTP 422: Unexpected value wait' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /stage dispatch failed: HTTP 422: Unexpected value wait/);
  const actions = result.calls.filter(([tool, command]) => tool === 'gh' && command === 'workflow');
  assert.deepEqual(actions.map((args) => args[2]), ['enable', 'run', 'disable']);
});

test('ahead candidate fast-forwards the trunk before proof', (t) => {
  const result = release(t, { POSITION: 'ahead', PUSH: '0' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.calls.some(
      ([tool, action, ...args]) =>
        tool === 'git' && action === 'push' && args.includes('refs/heads/candidate/test:refs/heads/demo/sales-crm'),
    ),
  );
});

test('a concurrent trunk push that already contains the candidate still releases it', (t) => {
  const result = release(t, { POSITION: 'ahead', PUSH: '1', AFTER: 'behind' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.calls.some(([, action, endpoint]) => action === 'api' && endpoint.endsWith(`/compare/newer...${sha}`)),
  );
});

test('diverged candidate auto-rebases, lands before proof, and releases the new head', (t) => {
  const next = 'b'.repeat(40);
  const result = release(t, {
    POSITION: 'diverged',
    NEW_SHA: next,
    NEW_POSITION: 'ahead',
    RELEASE_HEAD: next,
    EXPECT_PROOF_SHA: next,
  });
  assert.equal(result.status, 0, result.stderr);
  const rebase = result.calls.findIndex(([tool, action]) => tool === 'git' && action === 'rebase');
  const proof = result.calls.findIndex(([tool, action]) => tool === 'commit-proof' && action === 'require-full');
  assert.ok(rebase >= 0, 'candidate is rebased');
  assert.ok(proof > rebase, 'proof runs on the rebased head');
  assert.ok(
    result.calls.some(
      ([tool, action, ...args]) =>
        tool === 'git' &&
        action === 'push' &&
        args.includes(`--force-with-lease=refs/heads/candidate/test:${sha}`) &&
        args.includes('refs/heads/candidate/test:refs/heads/candidate/test'),
    ),
  );
  assert.ok(
    result.calls.some(
      ([tool, action, ...args]) =>
        tool === 'git' && action === 'push' && args.includes('refs/heads/candidate/test:refs/heads/demo/sales-crm'),
    ),
  );
  const dispatch = result.calls.find(([tool, command, action]) => tool === 'gh' && command === 'workflow' && action === 'run');
  assert.equal(dispatch[dispatch.indexOf('-f') + 1], `sha=${next}`);
});

for (const options of [
  { POSITION: 'diverged', REBASE_CONFLICT: '1' },
  { POSITION: 'ahead', PUSH: '1', AFTER: 'ahead' },
  { PROOF: 'narrow' },
]) {
  test(`refuses release: ${Object.values(options).join(' ')}`, (t) => {
    const result = release(t, options);
    assert.equal(result.status, 1);
    assert.ok(!result.calls.some(([, command, action]) => command === 'workflow' && ['enable', 'run'].includes(action)));
  });
}

for (const options of [{ JOBS: '0' }, { RELEASE_HEAD: 'c'.repeat(40) }, { VERDICT: 'failure' }]) {
  test(`stage is disabled after refusing ${Object.keys(options)[0]}`, (t) => {
    const result = release(t, options);
    assert.equal(result.status, 1);
    const workflow = result.calls.filter(([tool, action]) => tool === 'gh' && action === 'workflow');
    assert.deepEqual(
      workflow.map((args) => args.slice(2, 4)),
      [
        ['enable', 'zerops-stage.yml'],
        ['run', 'zerops-stage.yml'],
        ['disable', 'zerops-stage.yml'],
      ],
    );
  });
}

const stalled = [52840567675, 52845681857].map(id => ({id, status: 'queued', created_at: '2026-12-30T00:00:00Z'}));
const running = JSON.stringify([{id: 42, status: 'in_progress'}]);
/** @param {ReturnType<typeof release>} result */
const actions = result => result.calls.filter(([, command]) => command === 'workflow').map(call => call[2]);

test('stage-edge rejects a tag-only match before landing or proof', t => {
  const result = release(t, { ALLOWED: 'candidate/other' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /candidate\/test.*stage-edge/);
  assert.ok(!result.calls.some(([tool]) => tool === 'commit-proof' || tool === 'git'));
  assert.deepEqual(actions(result), []);
});

for (const options of [{ RUNS: running }, { RUNS: JSON.stringify(stalled), OTHER_JOBS: '1' },
  { RUNS: JSON.stringify([{id: 43, status: 'pending', created_at: new Date().toISOString().split('.')[0] + 'Z'}]) }]) {
  test(`active delivery blocks workflow changes: ${options.RUNS}`, t => {
    const result = release(t, options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /actions\/runs\//);
    assert.deepEqual(actions(result), []);
  });
}

test('both permanent jobless queues are ignored', t => {
  const result = release(t, { RUNS: JSON.stringify(stalled) });
  assert.equal(result.status, 0, result.stderr);
  for (const {id} of stalled) assert.ok(result.calls.some(call => call.join(' ').includes(`/runs/${id}/jobs`)));
  assert.deepEqual(actions(result), ['enable', 'run', 'disable']);
});

test('a second driver finishing while another runs leaves stage enabled', t => {
  for (const STATE of ['active', 'disabled_manually']) {
    const result = release(t, { STATE, AFTER_RUNS: running });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(actions(result), STATE === 'active' ? ['run'] : ['enable', 'run']);
  }
});
