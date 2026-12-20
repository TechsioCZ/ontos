import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import { loadStableConfig } from './config.mjs';
import { assertReopenEvidence, installKind, readActiveVersions } from './deploy-evidence.mjs';
import { createFakeZerops } from './maintenance-fixture.mjs';
import { appRouteLimits, assertRouteLimits, executeInstall, main, materializeRelease, planInstall, stageArtifacts, storefrontBuilds, verifyArtifacts, verifyDeployment } from './deploy.mjs';
import { configFileDigest, inspectRelease } from './release.mjs';

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));
const temp = (name) => {
  const root = mkdtempSync(join(tmpdir(), name));
  roots.push(root);
  return root;
};
const run = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const saturday = new Date('2026-11-28T09:00:00Z');
const COMMIT = 'a'.repeat(40);

test('the live app versions decide what an install deploys', () => {
  const none = { app: null, storefront: null, shop: null, n1: null };
  assert.equal(installKind({ ...none, storefront: COMMIT }, COMMIT), 'bootstrap-app');
  assert.equal(installKind({ ...none, app: COMMIT }, COMMIT), 'bootstrap-fronts');
  assert.equal(installKind({ ...none, app: 'e'.repeat(40) }, COMMIT), 'bootstrap-fronts');
  assert.equal(installKind({ ...none, app: COMMIT, n1: COMMIT }, COMMIT), 'update');
});

/** A published candidate whose app/zerops.yaml is the real canonical file, with built outputs faked. */
async function release({ reduced = false } = {}) {
  const root = temp('stable-deploy-');
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  run(root, 'init', '--quiet', '--bare', origin);
  run(root, 'init', '--quiet', '--initial-branch', 'demo/sales-crm', repo);
  for (const [key, value] of [['user.email', 't@example.invalid'], ['user.name', 't'], ['commit.gpgSign', 'false'], ['tag.gpgSign', 'false']]) {
    run(repo, 'config', key, value);
  }
  mkdirSync(join(repo, 'app/scripts/zerops'), { recursive: true });
  copyFileSync(fileURLToPath(new URL('../../app/zerops.yaml', import.meta.url)), join(repo, 'app/zerops.yaml'));
  writeFileSync(join(repo, 'app/scripts/zerops/push-service.sh'), '#!/usr/bin/env bash\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '--quiet', '-m', 'candidate');
  run(repo, 'remote', 'add', 'origin', origin);
  run(repo, 'push', '--quiet', 'origin', 'demo/sales-crm');
  run(repo, 'fetch', '--quiet', 'origin');
  const tag = 'sales-stable/2026-11-27';
  run(repo, 'tag', '--annotate', '--message', 'candidate', tag, 'HEAD');
  run(repo, 'push', '--quiet', 'origin', `refs/tags/${tag}`);
  const configPath = join(root, 'stable.config.json');
  const value = JSON.parse(readFileSync(new URL('example.config.json', import.meta.url), 'utf8'));
  if (reduced) {
    value.projectId = 'TMULOfPyTFWAKabzFcvANQ';
    for (const name of ['shop', 'n1']) {
      delete value.services[name];
      delete value.variables[name];
    }
  }
  writeFileSync(configPath, JSON.stringify(value));
  const config = await loadStableConfig(configPath);
  const inspected = inspectRelease({ cwd: repo, tag });
  const yaml = materializeRelease(repo, inspected.commit, config);
  const storefronts = join(root, 'storefront-push');
  for (const [pkg, kind] of storefrontBuilds(config)) {
    const archive = randomBytes(64);
    mkdirSync(join(storefronts, kind, 'app'), { recursive: true });
    writeFileSync(join(storefronts, kind, 'app/.zerops-storefront.tar.gz'), archive);
    writeFileSync(
      join(storefronts, kind, 'app/.zerops-storefront.json'),
      JSON.stringify({ setup: kind, package: pkg, sourceRevision: inspected.commit, archiveSha256: sha256(archive) }),
    );
  }
  const prebuilt = join(root, 'units.tar.zst');
  writeFileSync(prebuilt, randomBytes(64));
  const artifacts = join(root, 'artifacts');
  const configDigest = configFileDigest(configPath);
  const work = temp('stable-stage-');
  stageArtifacts({ repoRoot: repo, release: inspected, config, configDigest, yaml, output: artifacts, storefronts, prebuilt, work, now: saturday });
  return { root, repo, tag, configPath, config, configDigest, release: inspected, yaml, artifacts };
}

test('staged artifacts verify against the release and config, and any change is refused', async () => {
  const r = await release();
  const expected = { release: r.release, configDigest: r.configDigest, projectId: r.config.projectId, yaml: r.yaml };
  assert.match(verifyArtifacts(r.artifacts, expected).manifestDigest, /^[\da-f]{64}$/u);
  assert.throws(() => verifyArtifacts(r.artifacts, { ...expected, configDigest: '0'.repeat(64) }), /configDigest/u);
  writeFileSync(join(r.artifacts, 'shop/app/.zerops-storefront.tar.gz'), 'x');
  assert.throws(() => verifyArtifacts(r.artifacts, expected), /shop\/app\/\.zerops-storefront\.tar\.gz changed/u);
});

/** The fake stable Zerops project (every service ACTIVE) with workload statuses and active app versions as given; pushes recorded. */
function stable(config, activeVersions, { statuses = {}, failApp = false, origins = () => ({ status: 200 }) } = {}) {
  const zerops = createFakeZerops(config);
  for (const [name, status] of Object.entries(statuses)) zerops.byName(name).status = status;
  const calls = [];
  const reads = [];
  const fetchImpl = async (url) => {
    reads.push(url);
    const name = Object.keys(config.services).find((key) => url.endsWith(`/${config.services[key]}`));
    if (!name) return origins(url);
    const service = zerops.byName(name);
    return { ok: true, json: async () => ({ ...service, activeAppVersion: activeVersions[name] ? { name: activeVersions[name] } : null }) };
  };
  const push = async (step) => {
    calls.push(`push ${step.service}`);
    if (step.service === 'app' && failApp) throw new Error('app build failed');
  };
  return { zerops, client: zerops.client, fetchImpl, push, calls, reads };
}

const none = { app: null, storefront: null, shop: null, n1: null };
const plan = (r, z, extra = {}) =>
  planInstall({ repoRoot: r.repo, configPath: r.configPath, tag: r.tag, artifacts: r.artifacts, token: 't', checkTools: () => {}, client: z.client, fetchImpl: z.fetchImpl, work: temp('stable-plan-'), ...extra });
const steps = (planned) => planned.pushes.map((step) => `${step.service}:${step.setup}`);

test('the first install deploys the app alone, then front bootstrap and updates deploy all four app first', async () => {
  const r = await release();
  const first = await plan(r, stable(r.config, none));
  assert.equal(first.kind, 'bootstrap-app');
  assert.equal(first.commit, r.release.commit);
  assert.deepEqual(steps(first), ['app:app']);
  const second = await plan(r, stable(r.config, { ...none, app: r.release.commit }));
  assert.equal(second.kind, 'bootstrap-fronts');
  assert.deepEqual(steps(second), ['app:app', 'storefront:storefront', 'shop:shop', 'n1:n1']);
  const old = 'e'.repeat(40);
  // Missing fronts still require bootstrap keys when a newer release replaces the existing app.
  const resumed = await plan(r, stable(r.config, { ...none, app: old }));
  assert.equal(resumed.kind, 'bootstrap-fronts');
  assert.equal(resumed.commit, r.release.commit);
  assert.deepEqual(steps(resumed), ['app:app', 'storefront:storefront', 'shop:shop', 'n1:n1']);
  const update = await plan(r, stable(r.config, { app: old, storefront: old, shop: old, n1: old }));
  assert.equal(update.kind, 'update');
  assert.deepEqual(steps(update), ['app:app', 'storefront:storefront', 'shop:shop', 'n1:n1']);
});

test('DEV stages one common AKROS build, installs only app/storefront, and probes only deployed origins', async () => {
  const r = await release({ reduced: true });
  assert.deepEqual(storefrontBuilds(r.config), [['akros-storefront', 'storefront']]);
  const expected = { release: r.release, configDigest: r.configDigest, projectId: r.config.projectId, yaml: r.yaml };
  const { manifest } = verifyArtifacts(r.artifacts, expected);
  assert.deepEqual(Object.keys(manifest.services), ['app', 'storefront']);
  assert.deepEqual(Object.keys(manifest.files).sort(), [
    'app.tar', 'storefront/app/.zerops-storefront.json', 'storefront/app/.zerops-storefront.tar.gz', 'storefront/app/zerops.yaml', 'zerops.yaml',
  ]);
  const never = { app: null, storefront: null };
  assert.deepEqual(steps(await plan(r, stable(r.config, never))), ['app:app']);
  const fronts = await plan(r, stable(r.config, { ...never, app: r.release.commit }));
  assert.equal(fronts.kind, 'bootstrap-fronts');
  assert.deepEqual(steps(fronts), ['app:app', 'storefront:storefront']);
  const existing = stable(r.config, { app: 'e'.repeat(40), storefront: 'e'.repeat(40) });
  const update = await plan(r, existing);
  assert.equal(update.kind, 'update', 'removing shop/N1 does not bootstrap or reseed an existing app/storefront');
  assert.deepEqual(steps(update), ['app:app', 'storefront:storefront']);
  assert.deepEqual(update.projectHosts, [new URL(r.config.origins.shell).hostname, new URL(r.config.origins.storefront).hostname]);
  assert.deepEqual((await executeInstall(update, { push: existing.push })).pushed, ['app', 'storefront']);
  const all = { app: r.release.commit, storefront: r.release.commit };
  const live = stable(r.config, all);
  const checked = await verifyDeployment({ repoRoot: r.repo, configPath: r.configPath, tag: r.tag, token: 't', client: live.client, fetchImpl: live.fetchImpl });
  assert.deepEqual(checked.versions, all);
  assert.deepEqual(checked.origins, { shell: 200, storefront: 200 });
  assert.deepEqual(live.reads.slice(-2), [r.config.origins.shell, r.config.origins.storefront]);
  assert.equal(live.reads.length, 4, 'only two service reads and two public probes');
});

test('STABLE still builds AKROS once for storefront/shop plus its separate N1 build', async () => {
  const r = await release();
  assert.deepEqual(storefrontBuilds(r.config), [['akros-storefront', 'storefront'], ['n1-storefront', 'n1']]);
  assert.equal(readFileSync(join(r.artifacts, 'storefront/app/.zerops-storefront.tar.gz'), 'hex'), readFileSync(join(r.artifacts, 'shop/app/.zerops-storefront.tar.gz'), 'hex'));
});

test('artifact topology and archive identity cannot be changed even with a rewritten manifest', async () => {
  const r = await release({ reduced: true });
  const expected = { release: r.release, configDigest: r.configDigest, projectId: r.config.projectId, yaml: r.yaml };
  const file = join(r.artifacts, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...manifest, services: { ...manifest.services, n1: { setup: 'n1', path: 'n1' } } }));
  assert.throws(() => verifyArtifacts(r.artifacts, expected), /services differ from the configured topology/u);
  const archiveManifest = 'storefront/app/.zerops-storefront.json';
  const built = JSON.parse(readFileSync(join(r.artifacts, archiveManifest), 'utf8'));
  writeFileSync(join(r.artifacts, archiveManifest), JSON.stringify({ ...built, sourceRevision: 'f'.repeat(40) }));
  manifest.files[archiveManifest] = sha256(readFileSync(join(r.artifacts, archiveManifest)));
  writeFileSync(file, JSON.stringify(manifest));
  assert.throws(() => verifyArtifacts(r.artifacts, expected), /storefront archive is akros-storefront\/storefront/u);
  writeFileSync(join(r.artifacts, archiveManifest), JSON.stringify(built));
  manifest.files[archiveManifest] = sha256(readFileSync(join(r.artifacts, archiveManifest)));
  writeFileSync(join(r.artifacts, 'extra.tar'), 'unconfigured');
  manifest.files['extra.tar'] = sha256('unconfigured');
  writeFileSync(file, JSON.stringify(manifest));
  assert.throws(() => verifyArtifacts(r.artifacts, expected), /files differ from the configured topology/u);
});

test('active version reads use the configured services and public API appVersionName identity', async () => {
  const r = await release({ reduced: true });
  const reads = [];
  const versions = await readActiveVersions(r.config, {
    token: 't',
    fetchImpl: async (url) => {
      reads.push(url);
      const service = Object.keys(r.config.services).find((name) => url.endsWith(`/${r.config.services[name]}`));
      assert.ok(['app', 'storefront'].includes(service));
      return { ok: true, json: async () => ({ id: r.config.services[service], projectId: r.config.projectId, activeAppVersion: {}, userData: [{ key: 'appVersionName', content: r.release.commit }] }) };
    },
  });
  assert.deepEqual(versions, { app: r.release.commit, storefront: r.release.commit });
  assert.equal(reads.length, 2);
});

test('an install refuses a service of the demo or another project, and artifacts of another config', async () => {
  const r = await release();
  const demo = stable(r.config, none);
  demo.zerops.byName('n1').projectId = r.config.demoProjectId;
  await assert.rejects(plan(r, demo), /demo project/u);
  const renamed = stable(r.config, none);
  renamed.zerops.byName('shop').name = 'storefront';
  await assert.rejects(plan(r, renamed), /services\.shop is the Zerops service named storefront/u);
  const otherConfig = join(r.root, 'other.config.json');
  writeFileSync(otherConfig, `${readFileSync(r.configPath, 'utf8')}\n`);
  await assert.rejects(plan(r, stable(r.config, none), { configPath: otherConfig }), /configDigest/u);
});

test('an install pushes in order and a failed push stops it, naming what was pushed', async () => {
  const r = await release();
  const old = 'e'.repeat(40);
  const z = stable(r.config, { app: old, storefront: old, shop: old, n1: old });
  const result = await executeInstall(await plan(r, z), { push: z.push });
  assert.deepEqual(result.pushed, ['app', 'storefront', 'shop', 'n1']);
  assert.deepEqual(z.calls, ['push app', 'push storefront', 'push shop', 'push n1']);
  const failing = stable(r.config, { app: old, storefront: old, shop: old, n1: old }, { failApp: true });
  await assert.rejects(executeInstall(await plan(r, failing), { push: failing.push }), /failed after no push: app build failed/u);
  assert.deepEqual(failing.calls, ['push app']);
});

test('verify passes only when every workload is ACTIVE on the tag and every origin answers', async () => {
  const r = await release();
  const { commit } = r.release;
  // Resume runs trusted helpers from a newer workflow commit, not the serving release.
  run(r.repo, 'commit', '--allow-empty', '-m', 'workflow helpers');
  const head = run(r.repo, 'rev-parse', 'HEAD');
  assert.notEqual(head, commit);
  const all = { app: commit, storefront: commit, shop: commit, n1: commit };
  const verify = (z) => verifyDeployment({ repoRoot: r.repo, configPath: r.configPath, tag: r.tag, token: 't', client: z.client, fetchImpl: z.fetchImpl });
  const live = await verify(stable(r.config, all, { origins: (url) => ({ status: url.includes('ontos.') ? 302 : 200 }) }));
  assert.equal(live.tag, r.tag);
  assert.equal(live.commit, commit);
  await assert.rejects(verify(stable(r.config, { ...all, app: head })), /app runs/u);
  assert.deepEqual(live.versions, all);
  assert.deepEqual(Object.values(live.origins), [302, 200, 200, 200]);
  await assert.rejects(verify(stable(r.config, { ...all, shop: 'e'.repeat(40) })), /shop runs e{40}, not/u);
  await assert.rejects(verify(stable(r.config, all, { statuses: { n1: 'STOPPED' } })), /n1 is STOPPED/u);
  await assert.rejects(verify(stable(r.config, all, { origins: (url) => ({ status: url.includes('akros') ? 502 : 200 }) })), /akros\.example\.com answered 502/u);
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  await assert.rejects(verify(stable(r.config, all, { origins: () => Promise.reject(refused) })), /unreachable \(ECONNREFUSED\)/u);
});

test("the build decodes the app setup's whole storefront route limits with the release's own schema", () => {
  const canonical = readFileSync(new URL('../../app/zerops.yaml', import.meta.url), 'utf8');
  const routes = Object.keys(JSON.parse(appRouteLimits(canonical)));
  assert.deepEqual(assertRouteLimits(canonical), { routes: routes.length });
  const refused = /does not decode with the release's ChannelRouteLimitsSchema/u;
  const attempts = (route, count) => (text) => {
    const entry = new RegExp(`("${route.replaceAll('.', '\\.')}":\\{[^}]*"maxOwnerAttempts":)\\d+`, 'u');
    assert.match(text, entry);
    return text.replace(entry, (_, head) => `${head}${count}`);
  };
  // One attempt short of a route's owner attempt budget: Product listing and the priced Search listing.
  assert.throws(() => assertRouteLimits(attempts('products.list', 49)(canonical)), refused);
  assert.throws(() => assertRouteLimits(attempts('search.list', 2)(canonical)), refused);
  // A declared route without its entry, and an entry no release route declares.
  const last = /,"storefront-orders\.place":\{[^}]*\}/u;
  assert.match(canonical, last);
  assert.throws(() => assertRouteLimits(canonical.replace(last, '')), /Missing key/u);
  const unknown = canonical.replace('"contents.changes":{', '"guest-sessions.issue":{"deadlineMillis":10000,"maxBodyBytes":16384,"maxOwnerAttempts":2},"contents.changes":{');
  assert.notEqual(unknown, canonical);
  assert.throws(() => assertRouteLimits(unknown), /excess property/u);
  assert.throws(() => assertRouteLimits('zerops:\n  - setup: app\n    run: {}\n'), /sets no ONTOS_STOREFRONT_ROUTE_LIMITS/u);
});

test('the CLI takes one command and never mixes their options', async () => {
  const env = { ZEROPS_TOKEN: 't' };
  await assert.rejects(main(['--config', 'c', '--tag', 't'], { env }), /usage/u);
  await assert.rejects(main(['build', '--config', 'c', '--tag', 't', '--output', 'o', '--execute'], { env }), /usage/u);
  await assert.rejects(main(['verify', '--config', 'c', '--tag', 't', '--artifacts', 'a'], { env }), /usage/u);
  await assert.rejects(main(['install', '--config', 'c', '--tag', 't'], { env }), /usage/u);
  await assert.rejects(main(['install', '--config', 'c', '--tag', 't', '--artifacts', 'a'], { env: {} }), /ZEROPS_TOKEN is required/u);
});

test('reopening needs complete passed evidence of the release every workload runs, under this config', async () => {
  const { EVIDENCE_KIND, REQUIRED_CHECK_IDS } = await import('./verify.mjs');
  const r = await release();
  const { commit } = r.release;
  const evidence = (overrides = {}) => ({
    kind: EVIDENCE_KIND,
    schemaVersion: 1,
    phase: 'candidate',
    status: 'passed',
    tag: r.tag,
    tagObject: r.release.tagObject,
    commit,
    configDigest: r.configDigest,
    manifestDigest: '0'.repeat(64),
    projectId: r.config.projectId,
    finishedAt: '2026-11-28T08:00:00Z',
    checks: REQUIRED_CHECK_IDS.map((id) => ({ id, status: 'passed' })),
    ...overrides,
  });
  const running = (versions) => async (url) => {
    const name = Object.keys(r.config.services).find((key) => url.endsWith(`/${r.config.services[key]}`));
    return { ok: true, json: async () => ({ id: r.config.services[name], projectId: r.config.projectId, activeAppVersion: { name: versions[name] } }) };
  };
  const all = { app: commit, storefront: commit, shop: commit, n1: commit };
  const gate = (value, extra = {}) =>
    assertReopenEvidence(value, { config: r.config, configPath: r.configPath, token: 't', fetchImpl: running(all), now: saturday, repoRoot: r.repo, ...extra });
  assert.equal((await gate(evidence())).checks, REQUIRED_CHECK_IDS.length);
  const [first, ...rest] = REQUIRED_CHECK_IDS;
  await assert.rejects(gate(evidence({ checks: rest.map((id) => ({ id, status: 'passed' })) })), new RegExp(`lacks checks: ${first}`, 'u'));
  await assert.rejects(gate(evidence({ checks: REQUIRED_CHECK_IDS.map((id) => ({ id, status: id === first ? 'failed' : 'passed' })) })), /did not pass/u);
  await assert.rejects(gate(evidence({ status: 'failed' })), /status is failed/u);
  await assert.rejects(gate(evidence({ checks: [...REQUIRED_CHECK_IDS, first].map((id) => ({ id, status: 'passed' })) })), /twice/u);
  await assert.rejects(gate(evidence({ tagObject: 'f'.repeat(40) })), /tagObject/u);
  await assert.rejects(gate(evidence({ configDigest: '1'.repeat(64) })), /configDigest/u);
  await assert.rejects(gate(evidence({ finishedAt: '2026-11-25T08:00:00Z' })), /48 hours/u);
  await assert.rejects(gate(evidence(), { fetchImpl: running({ ...all, shop: 'e'.repeat(40) }) }), /shop=e/u);
  await assert.rejects(gate(evidence(), { configPath: undefined }), /config path/u);
});
