import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { remoteCalls } from '../remote-test-helper.mjs';
import { accessReleaseScript, main } from './gha-bootstrap.mjs';
import { stageAccessRelease } from './stage-access-release.mjs';
import { STABLE_PORTAL_TARGET } from './stage-commerce-portal.mjs';

const publisher = 'scripts/authorization-catalog-publish.mts';
const review = JSON.stringify({
  approvedRevision: 'revision', predecessorDigest: 'prior', successorDigest: 'next',
  missingFromBuild: ["a' $(echo expanded) `echo expanded` $HOME ; *"],
});
const reviewed = [[publisher, '--application-live', '--reviewed-transition', review]];

test('DEV keeps protected delivery and sends reviewed evidence literally with read-only grant verification', () => {
  assert.deepEqual(remoteCalls(accessReleaseScript(true)), [
    [publisher, '--keep-superseded', '--application-live'], ['scripts/demo/erp-editor-grants.mts'],
  ]);
  const script = `node() {
    command node "$@"
    if [ "$1" = scripts/demo/erp-editor-grants.mts ]; then
      echo '[erp-editor-grants] dry run: nothing is written'
      echo '[erp-editor-grants] done'
    fi
  }
  ${accessReleaseScript(true, review)}`;
  assert.deepEqual(remoteCalls(script), [...reviewed, ['scripts/demo/erp-editor-grants.mts', '--dry-run']]);
  assert.throws(() => accessReleaseScript(false, review), /cannot run as a check/);
  for (const input of [' ', '{}', 'null', '{', JSON.stringify({ ...JSON.parse(review), missingFromBuild: [] })]) {
    assert.throws(() => accessReleaseScript(true, input), /Invalid reviewed transition/);
  }
});

test('DEV refuses review outside applied dispatch resume before reading configuration', async () => {
  for (const [event, resume, apply] of [['push', 'apply', true], ['workflow_dispatch', '', true], ['workflow_dispatch', 'apply', false]]) {
    const env = { DEV_REVIEWED_TRANSITION: review, GITHUB_EVENT_NAME: event, DEV_RESUME: resume };
    await assert.rejects(main(['access-release', '--config', 'unused', ...(apply ? ['--apply'] : [])], { env }), /verified DEV resume/);
  }
});

test('STABLE records history then sends only its own evidence; publisher refusal stops delivery', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, '0001.json'), '{"modules":[]}');
  const env = {
    ZEROPS_PROJECT_ID: STABLE_PORTAL_TARGET.projectId, ZEROPS_APP_SERVICE_ID: STABLE_PORTAL_TARGET.services.app,
    ZEROPS_TOKEN: 'test', GITHUB_EVENT_NAME: 'workflow_dispatch', DEV_REVIEWED_TRANSITION: 'unrelated',
  };
  const calls = [];
  const deps = {
    assertServices: async () => ({ app: { status: 'ACTIVE' } }),
    remote(script, options) {
      if (options?.capture) {
        calls.push('history');
        return 'Recorded 3 field path(s) for release(s) r1. Releases still without paths: none.';
      }
      calls.push(remoteCalls(script));
      if (env.STABLE_REVIEWED_TRANSITION) throw new Error('publisher refused');
    },
  };
  const run = () => stageAccessRelease({ argv: ['--catalogs', directory], deps, env, log() {} });
  await run();
  env.STABLE_REVIEWED_TRANSITION = review;
  await assert.rejects(run(), /publisher refused/);
  env.STABLE_REVIEWED_TRANSITION = '{}';
  await assert.rejects(run(), /Invalid reviewed transition/);
  assert.deepEqual(calls, ['history', [[publisher, '--keep-superseded', '--application-live']], 'history', reviewed]);
});

test('STABLE checks only the verified candidate after protected refusal and still fails', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stable-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  copyFileSync(new URL(`../../app/${publisher}`, import.meta.url), join(root, publisher));
  writeFileSync(join(root, '0001.json'), '{"modules":[]}');
  const refusal = 'Access catalog publication failed: The current release was kept, so these capabilities reach no tenant as this build declares them: x. During an application rollback, publish nothing and recover forward. To release a deliberate removal or change, run again without --keep-superseded';
  const env = {
    ZEROPS_PROJECT_ID: STABLE_PORTAL_TARGET.projectId, ZEROPS_APP_SERVICE_ID: STABLE_PORTAL_TARGET.services.app,
    ZEROPS_TOKEN: 'test', DEV_REVIEWED_TRANSITION: review,
  };
  for (const [reason, checkStatus, eligible] of [[refusal, 0, true], [refusal, 9, true], ['unrelated', 0, false], [refusal, 0, false]]) {
    if (!eligible && reason === refusal) writeFileSync(join(root, publisher), 'older publisher');
    const calls = [];
    const deps = {
      assertServices: async () => ({ app: { status: 'ACTIVE' } }),
      remote(script, options) {
        if (options?.capture) {
          calls.push('history');
          return 'Recorded 3 field path(s) for release(s) r1. Releases still without paths: none.';
        }
        const result = spawnSync('sh', [], {
          cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/sbin', reason, checkStatus: String(checkStatus) },
          input: `node() {
            echo "$* $ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL"
            if [ "$2" = --check ]; then echo 'Reviewed transition: candidate'; return "$checkStatus"; fi
            echo "$reason" >&2
            return 1
          }
          ${script.replace('cd /var/www/app', 'cd .')}`,
        });
        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes(reason));
        calls.push(...result.stdout.trim().split('\n'));
        throw new Error('remote failed');
      },
    };
    await assert.rejects(stageAccessRelease({ argv: ['--catalogs', root], deps, env, log() {} }), /remote failed/);
    const composition = 'http://127.0.0.1:3001/_host/composition';
    assert.deepEqual(calls, ['history', `${publisher} --keep-superseded --application-live ${composition}`,
      ...(eligible ? [`${publisher} --check ${composition}`, 'Reviewed transition: candidate'] : [])]);
  }
});
