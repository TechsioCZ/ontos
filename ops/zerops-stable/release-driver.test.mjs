import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const sha = 'a'.repeat(40);
function release(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'ops/zerops-stable'), { recursive: true });
  mkdirSync(join(root, 'app/scripts/ci'), { recursive: true });
  copyFileSync(new URL('release.sh', import.meta.url), join(root, 'ops/zerops-stable/release.sh'));
  function stub(name, script) {
    writeFileSync(join(root, name), `#!/bin/bash\n{ printf '%s\\0' "${name}" "$@"; printf '\\0'; } >>calls\n${script}`, { mode: 0o755 });
  }
  stub('app/scripts/ci/commit-proof.sh', '[[ $1 == require-full && $RELEASE_SHA == "$SHA" && $PROOF == full ]]');
  stub('git', `case $1 in
    fetch) ;;
    push) exit "$PUSH" ;;
    ls-remote) echo newer ;;
    *) exit 2 ;;
  esac`);
  stub('gh', `case "$*" in
    api*/branches/candidate/test*) echo "$SHA" ;;
    api*/branches/demo/sales-crm*) echo trunk ;;
    api*/compare/trunk...$SHA*) echo "$POSITION" ;;
    api*/compare/newer...$SHA*) echo "$AFTER" ;;
    api*/workflows/*gates.yml/runs*head_sha=$SHA*) echo 1 ;;
    "workflow run"*) echo https://example.org/actions/runs/2 ;;
    workflow*|run*) ;;
    api*/jobs*) echo "$JOBS" ;;
    api*/runs/2*head_sha*) echo "$RELEASE_HEAD" ;;
    api*/runs/2*conclusion*) echo "completed/$VERDICT" ;;
    api*/runs/*head_sha*) echo "$SHA" ;;
    api*/runs/*conclusion*) echo completed/success ;;
    api*/runs/*status*) echo completed ;;
    *) exit 2 ;;
  esac`);
  const result = spawnSync('bash', ['ops/zerops-stable/release.sh', '--resume', 'candidate/test'], {
    cwd: root,
    env: { PATH: `${root}:/usr/bin:/bin`, HOME: root, SHA: sha, RELEASE_HEAD: sha, VERDICT: 'success', JOBS: '2', PROOF: 'full', POSITION: 'behind', PUSH: '0', AFTER: 'behind', ...options },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(join(root, 'calls'), 'utf8').split('\0\0').filter(Boolean).map((call) => call.split('\0')) };
}

test('resume checks full proof and dispatches the candidate even after trunk advanced', (t) => {
  const result = release(t);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(([tool, action]) => tool === 'app/scripts/ci/commit-proof.sh' && action === 'require-full'));
  assert.ok(!result.calls.some(([tool, action]) => tool === 'git' && action === 'push'));
  const requests = result.calls.filter(([tool, action]) => tool === 'gh' && action === 'api');
  assert.ok(requests.every(([, , endpoint]) => !endpoint.includes('/workflows/') && !endpoint.includes('/contents/')));
  const workflows = result.calls.filter(([tool, command]) => tool === 'gh' && command === 'workflow');
  const dispatches = workflows.filter((args) => args[2] === 'run');
  assert.equal(dispatches.length, 1);
  const [dispatch] = dispatches;
  assert.equal(dispatch[3], 'zerops-stage.yml');
  assert.equal(dispatch[dispatch.indexOf('--ref') + 1], 'candidate/test');
  assert.equal(dispatch[dispatch.indexOf('-f') + 1], `sha=${sha}`);
  assert.deepEqual(workflows.at(-1).slice(2, 4), ['disable', 'zerops-stage.yml']);
});
for (const PUSH of ['0', '1']) {
  test(`concurrent trunk push contains the candidate (push exit ${PUSH})`, (t) => {
    const result = release(t, { POSITION: 'ahead', PUSH });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.calls.some(([tool, action]) => tool === 'git' && action === 'push'));
    assert.ok(result.calls.some(([, action, endpoint]) => action === 'api' && endpoint.endsWith(`/compare/newer...${sha}`)));
  });
}
for (const options of [{ POSITION: 'diverged' }, { POSITION: 'ahead', PUSH: '1', AFTER: 'diverged' }, { PROOF: 'narrow' }]) {
  test(`refuses release: ${Object.values(options).join(' ')}`, (t) => {
    const result = release(t, options);
    assert.equal(result.status, 1);
    assert.ok(!result.calls.some(([, command, action]) => command === 'workflow' && ['enable', 'run'].includes(action)));
  });
}

for (const options of [{ JOBS: '0' }, { RELEASE_HEAD: 'b'.repeat(40) }, { VERDICT: 'failure' }]) {
  test(`stage is disabled after refusing ${Object.keys(options)[0]}`, (t) => {
    const result = release(t, options);
    assert.equal(result.status, 1);
    const workflow = result.calls.filter(([tool, action]) => tool === 'gh' && action === 'workflow');
    assert.deepEqual(workflow.map((args) => args.slice(2, 4)), [
      ['enable', 'zerops-stage.yml'], ['run', 'zerops-stage.yml'], ['disable', 'zerops-stage.yml'],
    ]);
  });
}
