import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { install } from './reference-deploy.mjs';

const shop = 'kWAsjGyoTHClG0pL4S1GJA';
const sha = 'a'.repeat(40);
const digest = createHash('sha256').update('fixture').digest('hex');
const version = `reference-${sha}-${digest}`;
// Execute only the transport's logger and receipt statements, never its API or upload code.
function pushOutput() {
  const source = readFileSync(new URL('../../app/scripts/zerops/push-service.sh', import.meta.url), 'utf8');
  const logger = source.match(/^service_name=.*?^log_error\(\).*?$/msu)[0];
  const create = source.match(/^ +log "app version create ended .*$/mu)[0];
  const submit = source.match(/^log "build and deploy process .*$/mu)[0];
  const result = spawnSync('bash', ['-eu', '-c', `
    setup=shop
    ${logger}
    attempt=1 version_id=abandoned
    ${create}
    log_error 'fixture diagnostic'
    attempt=2 version_id=new process_id=deploy
    ${create}
    log 'build and deploy request ended'
    ${submit}
  `], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0);
  assert.match(result.stderr, /\[shop\] fixture diagnostic/u);
  assert.doesNotMatch(result.stdout, /fixture diagnostic/u);
  return result.stdout;
}
const receipt = pushOutput();
function fixture(t) {
  const config = JSON.parse(readFileSync(new URL('../zerops-stable/example.config.json', import.meta.url)));
  config.projectId = 'TMULOfPyTFWAKabzFcvANQ';
  for (const key of ['shop', 'n1']) { delete config.services[key]; delete config.variables[key]; }
  config.origins = {
    shell: 'https://ontos.web-revolution.cz', storefront: 'https://ontos-akros.web-revolution.cz',
    shop: 'https://ontos-shop.web-revolution.cz', n1: 'https://ontos-n1.web-revolution.cz',
  };
  const artifacts = mkdtempSync(join(tmpdir(), 'reference-test-'));
  t.after(() => rmSync(artifacts, { recursive: true, force: true }));
  writeFileSync(join(artifacts, 'reference.tar.gz'), 'fixture');
  writeFileSync(join(artifacts, 'reference.json'), JSON.stringify({
    setup: 'dev-reference', package: '@app/storefront-reference', sourceRevision: sha,
    entrypoint: 'node index.js', archiveSha256: digest, nativeAddons: 0,
  }));
  const service = { activeAppVersion: null, projectId: config.projectId, name: 'shop', id: shop, status: 'STOPPED', subdomainAccess: false };
  const list = ['CLIENT_ID', 'CLIENT_SECRET', 'DEPLOYMENT_PROFILE'].map((suffix) => ({
    id: suffix, key: `ONTOS_STOREFRONT_${suffix}`, content: suffix === 'DEPLOYMENT_PROFILE' ? JSON.stringify({
      application: { storefrontApplicationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', storefrontAppId: 'ontos-demo-reference', tenantId: '3f3bacd0-8dc8-4228-820a-5b245f15c8c0' },
      d24: { apiBaseUrl: `${config.origins.shell}/commerce-storefront-api-api`, tokenUrl: `${config.origins.shell}/shell-super-app-api/auth/oauth2/token` },
    }) : 'fixture-only',
  }));
  const state = { service, list, pushes: 0, starts: 0, reads: 0, options: { config, artifacts, sha, apply: true }, live: version };
  state.install = () => install(state.options, {
    token: 'test', fetchImpl: async (url, options) => {
      state.reads++;
      if (options.method === 'PUT') {
        assert.equal(new URL(url).pathname, `/api/rest/public/service-stack/${shop}/start`);
        assert.equal(service.activeAppVersion.userDataList[0].content, version);
        state.starts++;
        service.status = 'ACTIVE';
        return Response.json({ id: 'process', status: 'FINISHED' });
      }
      assert.equal(options.method ?? 'GET', 'GET');
      const path = new URL(url).pathname;
      if (path === '/api/rest/public/process/deploy') return Response.json({
        id: state.processId ?? 'deploy', status: 'FINISHED', projectId: config.projectId, serviceStackId: shop,
        appVersion: { id: state.processVersion ?? 'new', name: state.processName === undefined ? version : state.processName },
      });
      assert.ok([`/api/rest/public/service-stack/${shop}`, `/api/rest/public/service-stack/${shop}/user-data`].includes(path));
      return Response.json(path.endsWith('/user-data') ? { list, total: list.length } : service);
    },
    run: (cmd, [script, ...args], { cwd, stdio }) => {
      state.pushes++;
      assert.equal(cmd, 'bash'); assert.match(script, /\/push-service.sh$/u);
      assert.deepEqual(args, [shop, 'shop', version]); assert.deepEqual(stdio, ['ignore', 'pipe', 'ignore']);
      const yaml = readFileSync(join(cwd, 'app/zerops.yaml'), 'utf8');
      assert.ok(yaml.includes(`ONTOS_REFERENCE_RELEASE: '${version}'`)); assert.ok(yaml.includes(digest)); assert.match(yaml, /port: 3070/u); assert.match(yaml, /exec node index.js/u);
      assert.doesNotMatch(yaml, /akros|fixture-only/iu);
      assert.equal(readFileSync(join(cwd, 'app/.zerops-storefront.tar.gz'), 'utf8'), 'fixture');
      if (state.mutableOnly) service.userData = [{ key: 'ONTOS_REFERENCE_RELEASE', content: version }];
      Object.assign(service, { status: state.status ?? 'ACTIVE', activeAppVersion: {
        id: state.activeId ?? 'new', status: state.versionStatus ?? 'ACTIVE', projectId: config.projectId, serviceStackId: shop,
        userDataList: state.mutableOnly ? [] : [{ key: 'ONTOS_REFERENCE_RELEASE', content: state.live }],
      } });
      return { status: 0, stdout: state.stdout ?? receipt };
    },
  });
  return state;
}

test('pushes only the staged reference to stopped shop, verifies and skips an identical retry', async (t) => {
  const state = fixture(t);
  assert.deepEqual(await state.install(), { sha, pushed: true });
  assert.deepEqual(await state.install(), { sha, pushed: false });
  assert.equal(state.pushes, 1);
});
test('rejects unverified inputs before transport', async (t) => {
  for (const change of [s => s.options.apply = false, s => s.options.config.projectId = 't1ljmn3DRDafgi8AuPvhdQ',
    s => s.options.sha = 'b'.repeat(40), s => writeFileSync(join(s.options.artifacts, 'reference.tar.gz'), 'changed')]) {
    const state = fixture(t); change(state); await assert.rejects(state.install());
    assert.equal(state.reads, 0); assert.equal(state.pushes, 0);
  }
});
test('wrong identity, transition, missing credentials or profile prevent any push', async (t) => {
  for (const change of [s => s.service.id = 'other', s => s.service.name = 'storefront', s => s.service.projectId = 'other',
    s => s.service.status = 'STARTING', s => s.list.splice(1, 1), s => s.list.pop(), s => s.list[0].content = '']) {
    const state = fixture(t); change(state); await assert.rejects(state.install()); assert.equal(state.pushes, 0);
  }
});
test('successful push exit is insufficient when the wrong version is active', async (t) => {
  const state = fixture(t); state.live = 'stale';
  await assert.rejects(state.install(), /not active/u); assert.equal(state.pushes, 1);
});

test('replaces stopped AKROS directly and resumes the same stopped reference without a second push', async (t) => {
  const state = fixture(t);
  state.service.activeAppVersion = { id: 'old', projectId: state.options.config.projectId, serviceStackId: shop, status: 'ACTIVE', userDataList: [] };
  state.service.userData = [{ key: 'appVersionName', content: 'akros' }];
  assert.deepEqual(await state.install(), { sha, pushed: true });
  assert.equal(state.starts, 0);
  state.service.status = 'STOPPED';
  state.list.push({ id: 'mirror', key: 'ONTOS_REFERENCE_RELEASE', content: version });
  assert.deepEqual(await state.install(), { sha, pushed: false });
  assert.equal(state.starts, 1);
  assert.equal(state.pushes, 1);
});

test('partial installed evidence cannot authorize a start or duplicate push', async (t) => {
  for (const partial of [{ activeAppVersion: { id: 'installed' } }, { userData: [{ key: 'appVersionName', content: version }] }]) {
    const state = fixture(t);
    Object.assign(state.service, partial);
    await assert.rejects(state.install(), /Unverified shop state/u);
    assert.equal(state.starts, 0);
    assert.equal(state.pushes, 0);
  }
});

test('only the exact submitted ACTIVE reference can start a still-stopped shop, once across retries', async (t) => {
  const state = fixture(t);
  state.status = 'STOPPED';
  assert.deepEqual(await state.install(), { sha, pushed: true });
  assert.deepEqual(await state.install(), { sha, pushed: false });
  assert.equal(state.starts, 1);
  assert.equal(state.pushes, 1);
});

test('wrong process, missing receipt, wrong active ID, incomplete activation or stale release never start shop', async (t) => {
  for (const change of [{ processId: 'other' }, { processVersion: 'other' }, { processName: null }, { processName: `${version}-other` }, { stdout: '' }, { activeId: 'abandoned' },
    { mutableOnly: true }, { versionStatus: 'DEPLOYING' }, { live: `reference-${'b'.repeat(40)}-${digest}` }]) {
    const state = fixture(t);
    Object.assign(state, change, { status: 'STOPPED' });
    await assert.rejects(state.install());
    assert.equal(state.starts, 0);
    assert.equal(state.pushes, 1);
  }
});

test('rejects ambiguous, reordered, wrong-service and abandoned upload receipts before starting', async (t) => {
  const lines = receipt.trimEnd().split('\n');
  for (const stdout of [receipt + lines.at(-1), receipt + lines[1], receipt.replaceAll('[shop]', 'shop'),
    receipt.replace('[shop]', '[app]'), receipt.replace('for app version new', 'for app version abandoned'),
    receipt.replace('attempt 2', 'attempt 1'), receipt.replace('version abandoned', 'version new')]) {
    const state = fixture(t);
    Object.assign(state, { stdout, status: 'STOPPED' });
    await assert.rejects(state.install(), /Invalid push receipt/u);
    assert.equal(state.starts, 0);
  }
});

test('rejects the wrong Demo tenant, app or registry identity before push or resume', async (t) => {
  for (const change of [{ tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }, { storefrontAppId: 'akros' }, { storefrontApplicationId: 'invalid' }]) {
    for (const resume of [false, true]) {
      const state = fixture(t);
      if (resume) {
        await state.install();
        state.service.status = 'STOPPED';
      }
      const entry = state.list[2];
      const profile = JSON.parse(entry.content);
      Object.assign(profile.application, change);
      entry.content = JSON.stringify(profile);
      await assert.rejects(state.install(), /Expected DEV reference profile/u);
      assert.equal(state.pushes, Number(resume));
      assert.equal(state.starts, 0);
    }
  }
});
