import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { stageAccessRelease } from './stage-access-release.mjs';
import { STABLE_PORTAL_TARGET } from './stage-commerce-portal.mjs';

const env = {
  ZEROPS_APP_SERVICE_ID: STABLE_PORTAL_TARGET.services.app,
  ZEROPS_PROJECT_ID: STABLE_PORTAL_TARGET.projectId,
  ZEROPS_TOKEN: 'token',
};

/** A catalogs directory as the workflow writes it, and the app container as a recorder of what ran there. */
const world = ({ failHistory = false, failPublication = false } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'ontos-stage-access-'));
  writeFileSync(join(directory, '0001.json'), '{"modules":[]}');
  writeFileSync(join(directory, '0002.json'), '{"modules":[]}');
  const ran = [];
  const deps = {
    assertServices: async (config) => {
      assert.equal(config, STABLE_PORTAL_TARGET, 'only the STABLE target');
      return { app: { status: 'ACTIVE' } };
    },
    remote: (script, options) => {
      if (script.includes('--historical-declarations')) {
        ran.push(`history${options?.capture === true ? ' (captured)' : ''}`);
        if (failHistory) throw new Error('the historical field path recording failed');
        return 'Recorded 3 field path(s) for release(s) r1. Releases still without paths: none.';
      }
      assert.doesNotMatch(script, /erp-editor-grants/u);
      ran.push(script.includes('--keep-superseded --application-live') ? 'publish' : `other: ${script}`);
      if (failPublication) throw new Error('a step on the app container failed (its output is above)');
      return undefined;
    },
  };
  return { cleanup: () => rmSync(directory, { force: true, recursive: true }), deps, directory, ran };
};

test('records the field paths of earlier releases first, then publishes only the catalog', async () => {
  const { cleanup, deps, directory, ran } = world();
  try {
    const result = await stageAccessRelease({ argv: ['--catalogs', directory], deps, env, log: () => {} });
    assert.deepEqual(ran, ['history (captured)', 'history (captured)', 'publish']);
    assert.deepEqual(result.history.releasesWithoutPaths, []);
    assert.equal(result.release.applied, true);
  } finally {
    cleanup();
  }
});

test('history failure stops before publication and publication failure propagates', async () => {
  for (const failure of [{ failHistory: true }, { failPublication: true }]) {
    const { cleanup, deps, directory, ran } = world(failure);
    try {
      await assert.rejects(stageAccessRelease({ argv: ['--catalogs', directory], deps, env, log: () => {} }), /failed/u);
      assert.deepEqual(ran, failure.failHistory ? ['history (captured)'] : ['history (captured)', 'history (captured)', 'publish']);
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
      run(['--catalogs', directory], { ZEROPS_PROJECT_ID: STABLE_PORTAL_TARGET.demoProjectId }),
      /Unexpected STABLE target/u,
    );
    await assert.rejects(run(['--catalogs', directory], { ZEROPS_APP_SERVICE_ID: 'another' }), /Unexpected STABLE target/u);
    await assert.rejects(run(['--catalogs', directory], { ZEROPS_TOKEN: '' }), /ZEROPS_TOKEN/u);
    await assert.rejects(run([], {}), /Usage/u);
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
        if (!script.includes('--historical-declarations')) return remote(script, options);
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
    await run(unrelated);
    assert.deepEqual(ran, ['history', 'history', 'publish']);
    for (const [output, status] of [
      [invalid, 1],
      [refusal, 1],
      [`${unrelated}.`, 1],
      [`${unrelated}\n${invalid}`, 1],
      [`${unrelated}\n${unrelated}`, 1],
      [unrelated, 0],
      [unrelated, 2],
      [`${invalid}\nRecorded 1 field path(s) for release(s) r1. Releases still without paths: none.`, 0],
    ]) {
      await assert.rejects(run(output, status), /Command failed/u);
      assert.deepEqual(ran, ['history']);
    }
  } finally {
    cleanup();
  }
});
