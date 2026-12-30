import { remoteCalls } from '../remote-test-helper.mjs';
import { operationalError } from '../rejection-test-helper.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { accessReleaseScript } from './gha-bootstrap.mjs';
import { stageAccessRelease } from './stage-access-release.mjs';
import { STABLE_PORTAL_TARGET } from './stage-commerce-portal.mjs';

const env = {
  ZEROPS_APP_SERVICE_ID: STABLE_PORTAL_TARGET.services.app,
  ZEROPS_PROJECT_ID: STABLE_PORTAL_TARGET.projectId,
  ZEROPS_TOKEN: 'token',
};

/** A catalogs directory as the workflow writes it, and the app container as a recorder of what ran there. */
const world = ({ summaries, failHistory = false, failPublication = false } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'ontos-stage-access-'));
  writeFileSync(join(directory, '0001.json'), '{"modules":[]}');
  writeFileSync(join(directory, '0002.json'), '{"modules":[]}');
  const ran = [];
  const deps = {
    assertServices: async (config) => {
      assert.equal(config, STABLE_PORTAL_TARGET, 'only the STABLE target');
      return { app: { status: 'ACTIVE' } };
    },
    validateCovered: async (root, covered) => {
      assert.equal(root, directory);
      assert.deepEqual(covered.map(({ name }) => name), ['0002.json']);
      ran.push('validate');
    },
    remote: (script, options) => {
      if (options?.capture === true) {
        ran.push(`history${options?.capture === true ? ' (captured)' : ''}`);
        if (failHistory) throw new Error('the historical field path recording failed');
        return summaries?.shift() ?? 'Recorded 3 field path(s) for release(s) r1. Releases still without paths: none.';
      }
      assert.deepEqual(remoteCalls(`node() {
        command node "$@"
        echo 'Access catalog publication: unchanged release=r1 attempt=a1 composition=revision tenants=1 newItems=0'
      }
      ${script}`), [
        ['scripts/authorization-catalog-publish.mts', '--keep-superseded', '--application-live'],
        ['scripts/demo/erp-editor-grants.mts'],
      ]);
      assert.ok(script.split('\n').includes(`export ZEROPS_PROJECT_ID=${STABLE_PORTAL_TARGET.projectId}`));
      ran.push('publish');
      if (failPublication) throw new Error('a step on the app container failed (its output is above)');
      return undefined;
    },
  };
  return { cleanup: () => rmSync(directory, { force: true, recursive: true }), deps, directory, ran };
};

test('records field paths, publishes and reconciles shop operators against the published catalog', async () => {
  const { cleanup, deps, directory, ran } = world();
  try {
    const result = await stageAccessRelease({ argv: ['--catalogs', directory], deps, env, log: () => {} });
    assert.deepEqual(ran, ['history (captured)', 'validate', 'publish']);
    assert.deepEqual(result.history.releasesWithoutPaths, []);
    assert.equal(result.release.applied, true);
  } finally {
    cleanup();
  }
});

test('only the STABLE release names its project to the grants step, which knows the same project', () => {
  const grants = readFileSync(new URL('../../app/scripts/demo/erp-editor-grants.mts', import.meta.url), 'utf8');
  assert.ok(grants.includes(`STABLE_ZEROPS_PROJECT_ID = '${STABLE_PORTAL_TARGET.projectId}'`));
  for (const apply of [true, false]) assert.doesNotMatch(accessReleaseScript(apply), /ZEROPS_PROJECT_ID/u);
});

test('a failed shop role reconciliation stops the release without logging operator data', async (t) => {
  const { cleanup, deps, directory } = world();
  t.after(cleanup);
  const remote = deps.remote;
  deps.remote = (script, options) => {
    if (options?.capture) return remote(script, options);
    return execFileSync('sh', [], {
      encoding: 'utf8',
      input: `node() {
        case "$1" in
          scripts/authorization-catalog-publish.mts) echo 'Access catalog publication: published release=r1 attempt=a1 composition=revision' ;;
          scripts/demo/erp-editor-grants.mts) echo operator-private >&2; return 3 ;;
        esac
      }
      ${script.replace('cd /var/www/app', ':')}`,
      stdio: 'pipe',
    });
  };
  await assert.rejects(stageAccessRelease({ argv: ['--catalogs', directory], deps, env, log() {} }), (error) => {
    assert.match(error.stderr, /Shop role reconciliation failed/);
    assert.doesNotMatch(error.stdout + error.stderr, /operator-private/);
    return true;
  });
});

test('invalid declarations still stop publication even when live field paths are complete', async (t) => {
  const { cleanup, deps, directory, ran } = world();
  t.after(cleanup);
  deps.validateCovered = async () => { throw new Error('invalid historical declaration'); };
  await assert.rejects(stageAccessRelease({ argv: ['--catalogs', directory], deps, env, log() {} }), /invalid historical declaration/);
  assert.deepEqual(ran, ['history (captured)']);
});

test('history failure stops before publication and publication failure propagates', async () => {
  for (const failure of [{ failHistory: true }, { failPublication: true }]) {
    const { cleanup, deps, directory, ran } = world(failure);
    try {
      await assert.rejects(stageAccessRelease({ argv: ['--catalogs', directory], deps, env, log: () => {} }), operationalError);
      assert.deepEqual(ran, failure.failHistory ? ['history (captured)'] : ['history (captured)', 'validate', 'publish']);
    } finally {
      cleanup();
    }
  }
});

test('refuses any target but STABLE, a missing token or catalogs directory, before anything connects', async () => {
  const { cleanup, deps, directory, ran } = world();
  try {
    const run = (argv, overrides) => stageAccessRelease({ argv, deps, env: { ...env, ...overrides }, log: () => {} });
    await assert.rejects(
      run(['--catalogs', directory], { ZEROPS_PROJECT_ID: STABLE_PORTAL_TARGET.demoProjectId }), operationalError);
    await assert.rejects(run(['--catalogs', directory], { ZEROPS_APP_SERVICE_ID: 'another' }), operationalError);
    await assert.rejects(run(['--catalogs', directory], { ZEROPS_TOKEN: '' }), operationalError);
    await assert.rejects(run([], {}), operationalError);
    assert.deepEqual(ran, []);
  } finally {
    cleanup();
  }
});

test('only an unrelated catalog may be skipped before STABLE publication', async () => {
  const refusal = 'Access catalog publication failed: access_catalog_release_declarations_refused: ';
  const unrelated = `${refusal}These declarations did not produce any release that lacks field paths; nothing was recorded`;
  const invalid = `${refusal}sales: duplicate capability key`;
  const { cleanup, deps, directory, ran } = world();
  try {
    writeFileSync(join(directory, 'node'), '#!/bin/sh\nprintf "%s\\n" "$OUTPUT" >&2\nexit "$STATUS"\n', { mode: 0o755 });
    const remote = deps.remote;
    const run = (output, status = 1) => {
      ran.length = 0;
      deps.remote = (script, options) => {
        if (options?.capture !== true) return remote(script, options);
        ran.push('history');
        return execFileSync('sh', [], {
          encoding: 'utf8',
          env: { PATH: `${directory}:${process.env.PATH}`, OUTPUT: output, STATUS: String(status) },
          input: script.replace('cd /var/www/app', `cd "${directory}"`),
          stdio: 'pipe',
        });
      };
      return stageAccessRelease({ argv: ['--catalogs', directory], deps, env, log: () => {} });
    };
    const noMatch = `${unrelated}. Releases still without paths: `;
    await run(`${noMatch}none.`);
    assert.deepEqual(ran, ['history', 'validate', 'publish']);
    await assert.rejects(run(`${noMatch}abc-123.`), operationalError);
    assert.deepEqual(ran, ['history', 'history']);
    for (const [output, status] of [
      [unrelated, 1],
      [`${noMatch}none.\n${invalid}`, 1],
      [invalid, 1],
      [refusal, 1],
      [`${unrelated}.`, 1],
      [`${unrelated}\n${invalid}`, 1],
      [`${unrelated}\n${unrelated}`, 1],
      [unrelated, 0],
      [unrelated, 2],
      [`${invalid}\nRecorded 1 field path(s) for release(s) r1. Releases still without paths: none.`, 0],
    ]) {
      await assert.rejects(run(output, status), operationalError);
      assert.deepEqual(ran, ['history']);
    }
  } finally {
    cleanup();
  }
});

test('publication waits for all catalogs and stops if even one historical release remains uncovered', async () => {
  const partial = 'Recorded 1 field path(s) for release(s) r1. Releases still without paths: r2.';
  for (const complete of [false, true]) {
    const last = complete
      ? 'Recorded 1 field path(s) for release(s) r2. Releases still without paths: none.'
      : 'No match. Releases still without paths: r2.';
    const { cleanup, deps, directory, ran } = world({ summaries: [partial, last] });
    try {
      const result = stageAccessRelease({ argv: ['--catalogs', directory], deps, env, log: () => {} });
      if (complete) await result;
      else await assert.rejects(result, operationalError);
      assert.deepEqual(ran, ['history (captured)', 'history (captured)', ...(complete ? ['publish'] : [])]);
    } finally {
      cleanup();
    }
  }
});
