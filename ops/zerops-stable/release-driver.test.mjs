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
    writeFileSync(join(root, name), `#!/bin/bash\necho "${name} $*" >>calls\n${script}`, { mode: 0o755 });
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
    api*/jobs*) echo 2 ;;
    api*/runs/*head_sha*) echo "$SHA" ;;
    api*/runs/*conclusion*) echo completed/success ;;
    api*/runs/*status*) echo completed ;;
    *) exit 2 ;;
  esac`);
  const result = spawnSync('bash', ['ops/zerops-stable/release.sh', '--resume', 'candidate/test'], {
    cwd: root,
    env: { PATH: `${root}:/usr/bin:/bin`, HOME: root, SHA: sha, PROOF: 'full', POSITION: 'behind', PUSH: '0', AFTER: 'behind', ...options },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(join(root, 'calls'), 'utf8') };
}

test('resume checks full proof and dispatches the candidate even after trunk advanced', (t) => {
  const result = release(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /commit-proof.sh require-full/);
  assert.doesNotMatch(result.calls, /gates.yml|git push|contents\//);
  assert.match(result.calls, new RegExp(`workflow run zerops-stage.yml .*--ref candidate/test -f sha=${sha}`));
  assert.match(result.calls, /workflow disable zerops-stage.yml/);
});
for (const PUSH of ['0', '1']) {
  test(`concurrent trunk push contains the candidate (push exit ${PUSH})`, (t) => {
    const result = release(t, { POSITION: 'ahead', PUSH });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.calls, /git push/);
    assert.match(result.calls, /compare\/newer/);
  });
}
for (const options of [{ POSITION: 'diverged' }, { POSITION: 'ahead', PUSH: '1', AFTER: 'diverged' }, { PROOF: 'narrow' }]) {
  test(`refuses release: ${Object.values(options).join(' ')}`, (t) => {
    const result = release(t, options);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.calls, /workflow enable/);
  });
}
