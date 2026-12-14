import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { inspect } from './zerops-main.mjs';
import { migratorKeys, prepare } from './zerops-main-plan.mjs';

const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const read = (path) => readFileSync(new URL(`../../app/${path}`, import.meta.url), 'utf8');
const recipes = parse(read('zerops.yaml')).zerops;
const setups = recipes.map((r) => r.setup).filter((name) => !name.endsWith('-worker') && name !== 'cloudflared');
const keys = migratorKeys(recipes, setups);
const env = {
  GITHUB_REPOSITORY: 'TechsioCZ/ontos',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_SHA: 'a'.repeat(40),
  MAIN_ZEROPS_PROJECT_ID: 'UaSxKjiwQJAAjdugIQq5ZQ',
  MAIN_ZEROPS_READ_TOKEN: 'test',
  MAIN_COMPOSITION_URL: `https://api.cloudflare.com/client/v4/accounts/${'a'.repeat(32)}/storage/kv/namespaces/${'b'.repeat(32)}/values/active`,
};
const projectId = env.MAIN_ZEROPS_PROJECT_ID;
const intent = JSON.parse(read('topology/application-release-intent.json'));
const topology = JSON.parse(read('topology/reference-topology.json'));
const fresh = intent.modules.map(({ appId }) => topology.verticals.find((v) => v.id === appId));
const unit = ({ id, path, package: packageName }) => ({ id, path, packageName });
const selection = {
  complete: fresh.map(unit),
  fresh: fresh.map(unit),
  retained: [],
  shell: { mode: 'fresh', unit: unit(topology.shell) },
};
const impact = {
  comparison: { mode: 'full', headRevision: env.GITHUB_SHA },
  phases: [
    { stageSetup: 'migrator' },
    { stageSetup: 'spicedb' },
    ...topology.verticals.map(({ id }) => ({ kind: 'provider', id, stageSetup: id })),
    { stageSetup: 'outbox-worker-host' },
    { kind: 'shell', id: topology.shell.id, stageSetup: 'shellsuperapp' },
  ],
};
const plan = prepare(env.GITHUB_SHA, impact, selection, recipes);

test('full build follows reviewed membership and never assumes publication baseline', () => {
  assert.deepEqual(
    plan.units.map((u) => u.id),
    [...intent.modules.map((m) => m.appId), topology.shell.id],
  );
  assert.throws(() => prepare('b'.repeat(40), impact, selection, recipes));
  assert.throws(() => prepare(env.GITHUB_SHA, impact, { ...selection, retained: fresh }, recipes));
});

test('collect every deployed migrator reference, including future keys', () => {
  const referenced = [...new Set([...read('zerops.yaml').matchAll(/\$\{migrator_([A-Z0-9_]+)\}/g)].map((m) => m[1]))];
  assert.deepEqual(keys, referenced.sort());
  const next = structuredClone(recipes);
  next.find((r) => r.setup === 'shellsuperapp').run.envVariables.EXTRA = '${migrator_FUTURE_KEY}';
  assert.ok(migratorKeys(next, setups).includes('FUTURE_KEY'));
});

function fixture() {
  const project = { id: projectId, name: 'OntOS - PROD', status: 'ACTIVE', tagList: ['main-autodeploy'] };
  const required = {
    migrator: keys,
    spicedb: [
      'SPICEDB_DATABASE_PASSWORD',
      'SPICEDB_GRPC_PRESHARED_KEY',
      'SPICEDB_GRPC_TLS_CERT',
      'SPICEDB_GRPC_TLS_KEY',
      'SPICEDB_HTTP_TLS_CERT',
      'SPICEDB_HTTP_TLS_KEY',
    ],
    shellsuperapp: [
      'BETTER_AUTH_SECRET',
      'BETTER_AUTH_URL',
      'BETTER_AUTH_TRUSTED_ORIGINS',
      'ONTOS_GATEWAY_PRIVATE_JWK',
    ],
  };
  const list = ['db18', ...plan.setups].map((setup, i) => ({
    id: String(i).padStart(22, '0'),
    name: setup.replaceAll('-', ''),
    projectId,
    isSystem: false,
    status: setup === 'migrator' ? 'STOPPED' : i ? 'READY_TO_DEPLOY' : 'ACTIVE',
    subdomainAccess: false,
  }));
  const pages = list.map(({ id, name }) => {
    const rows = (required[name] ?? ['ONTOS_GATEWAY_PUBLIC_JWKS']).map((key) => ({
      key,
      content: 'never-export',
      serviceStackId: id,
      projectId,
      type: 'USER',
    }));
    return { list: rows, count: rows.length, total: rows.length, offset: 0 };
  });
  const endpoints = new Map(
    list.map(({ id }, i) => [`/service-stack/${id}/user-data?limit=100&offset=0&sort=key`, pages[i]]),
  );
  const reads = [];
  const file = {
    envFile: [
      `ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL="${env.MAIN_COMPOSITION_URL}"`,
      'ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN="never-export"',
      'zeropsSubdomainString="https://\\${hostname}-1e7a-\\${port}.prg1.zerops.app"',
    ].join('\n'),
  };
  const get = async (path) => {
    if (path === `/project/${projectId}`) return project;
    if (path === `/project/${projectId}/service-stack?isSystem=false&limit=100`) return { list, total: list.length };
    if (path.startsWith('/service-stack/')) {
      reads.push(path);
      assert.ok(endpoints.has(path), `Unexpected service read: ${path}`);
      return endpoints.get(path);
    }
    assert.equal(path, `/project/${projectId}/env-file?name=&overrideEnvIsolation=none&userOnly=false&reveal=false`);
    return file;
  };
  return { project, list, get, file, pages, reads };
}

test('missing config, wrong event or different SHA makes no provider request', async () => {
  let calls = 0;
  for (const override of [
    { MAIN_ZEROPS_PROJECT_ID: '' },
    { MAIN_ZEROPS_PROJECT_ID: 'X'.repeat(22) },
    { MAIN_COMPOSITION_URL: '' },
    { MAIN_COMPOSITION_URL: 'https://other.invalid/' },
    { MAIN_ZEROPS_READ_TOKEN: '', ZEROPS_TOKEN: 'other' },
    { GITHUB_REF: 'refs/heads/other' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_SHA: 'b'.repeat(40) },
  ]) {
    await assert.rejects(
      inspect({ ...env, ...override }, plan, () => {
        calls++;
      }),
    );
  }
  assert.equal(calls, 0);
});

test('a stopped migrator is safe to inspect; never export provider secrets or infer a deployment', async () => {
  const placement = await inspect(env, plan, fixture().get);
  assert.equal(placement.targets.length, plan.units.length);
  assert.deepEqual(Object.keys(placement.services), plan.setups);
  for (const target of placement.targets) assert.equal(placement.services[target.setup], target.serviceId);
  assert.equal(placement.targets.at(-1).baseUrl, 'https://shellsuperapp-1e7a-3020.prg1.zerops.app/');
  assert.ok(!JSON.stringify(placement).includes('never-export'));
});

test('a stopped retired module keeps its registered identity; core services must remain available', async () => {
  const f = fixture();
  const slot = f.list.find(({ name }) => name === 'symmyintegration');
  slot.status = 'STOPPED';
  const reduced = { ...plan, units: plan.units.filter(({ id }) => id !== 'symmy-integration') };
  const placement = await inspect(env, reduced, f.get);
  assert.equal(placement.services['symmy-integration'], slot.id);
  assert.ok(!placement.targets.some(({ serviceId }) => serviceId === slot.id));
  for (const name of ['shellsuperapp', 'outboxworkerhost', 'spicedb', 'db18']) {
    const core = fixture();
    core.list.find((s) => s.name === name).status = 'STOPPED';
    await assert.rejects(inspect(env, reduced, core.get));
  }
});

test('never read user data for an unvalidated service ID', async () => {
  for (const override of [{ projectId: 'X'.repeat(22) }, { id: 'invalid' }]) {
    const f = fixture();
    Object.assign(f.list.at(-1), override);
    await assert.rejects(inspect(env, plan, f.get));
    const allowed = new Set(
      f.list.slice(0, -1).map(({ id }) => `/service-stack/${id}/user-data?limit=100&offset=0&sort=key`),
    );
    for (const path of f.reads) assert.ok(allowed.has(path), `Read outside validated services: ${path}`);
  }
});

test('read every vault page and reject duplicates across pages', async () => {
  const f = fixture();
  const page = f.pages[1];
  const last = page.list.pop();
  page.count--;
  const next = { list: [last], count: 1, total: page.total, offset: page.count };
  const get = (path) =>
    path === `/service-stack/${f.list[1].id}/user-data?limit=100&offset=${page.count}&sort=key` ? next : f.get(path);
  await inspect(env, plan, get);
  next.list[0] = page.list[0];
  await assert.rejects(inspect(env, plan, get), /duplicate/);
});

test('reject incomplete user data and rows bound to another service or project', async () => {
  for (const change of [
    (page) => page.total++,
    (page) => page.count--,
    (page) => page.offset++,
    (page, f) => {
      page.list[0].serviceStackId = f.list[0].id;
    },
    (page) => {
      page.list[0].projectId = 'X'.repeat(22);
    },
  ]) {
    const f = fixture();
    change(f.pages[1], f);
    await assert.rejects(inspect(env, plan, f.get));
  }
});

test('reject scope drift, active migrators, unsafe origins and each absent migrator key', async () => {
  for (const change of [
    (f) => {
      f.project.name = 'other';
    },
    (f) => {
      f.project.tagList = [];
    },
    (f) => f.list.pop(),
    (f) => {
      Object.assign(f.pages.at(-1), { list: [], count: 0, total: 0 });
    },
    (f) => {
      f.list.at(-1).id = f.list[1].id;
    },
    (f) => {
      f.list[1].subdomainAccess = true;
    },
    (f) => {
      f.list[1].status = 'ACTIVE';
    },
    (f) => {
      const page = f.pages.at(-1);
      page.list.push({ ...page.list[0], key: 'ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL' });
      page.count = page.total = page.list.length;
    },
    (f) => {
      f.file.envFile = f.file.envFile.replace('b'.repeat(32), 'c'.repeat(32));
    },
    (f) => {
      f.file.envFile = f.file.envFile.replace('ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN', 'OTHER');
    },
    (f) => {
      f.file.envFile = f.file.envFile.replace('\\${hostname}-1e7a-', 'unrelated.example');
    },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(inspect(env, plan, f.get));
  }
  for (const key of keys) {
    const f = fixture();
    const page = f.pages[1];
    page.list = page.list.filter((item) => item.key !== key);
    page.count = page.total = page.list.length;
    await assert.rejects(inspect(env, plan, f.get), new RegExp(key));
  }
});

// CI supplies the actual selection and a clean Git checkout. Fixture IDs never enter job outputs.
test('native plans bind every reviewed build to HEAD', { skip: !process.env.MAIN_PLAN }, async () => {
  const { planBuilds } = await import('./zerops-main-build.mjs');
  const actual = JSON.parse(process.env.MAIN_PLAN);
  const targets = actual.units.map(({ setup }, index) => ({
    setup,
    serviceId: String(index).padStart(22, '0'),
    baseUrl: `https://${setup}.invalid/`,
  }));
  const builds = await planBuilds(
    { GITHUB_SHA: process.env.GITHUB_SHA, MAIN_WORKERS_DEV_SUBDOMAIN: 'offline' },
    actual,
    { sha: actual.sha, projectId, targets },
  );
  assert.equal(builds.length, intent.modules.length + 1);
  assert.equal(new Set(builds.map(({ release }) => release.assetsOrigin)).size, builds.length);
  for (const { environment, release } of builds) {
    assert.equal(environment.ULTRAMODERN_SOURCE_REVISION, process.env.GITHUB_SHA);
    assert.equal(environment.MODERN_ASSET_PREFIX, release.assetsOrigin);
    assert.ok(release.buildMarker);
  }
});

test(
  'reviewed migration requirements resolve and the provider packages the intent',
  { skip: !process.env.MAIN_PLAN },
  async () => {
    const require = createRequire(new URL('../../app/package.json', import.meta.url));
    const { Effect } = require('effect');
    const { NodeServices } = require('@effect/platform-node');
    const { loadApplicationMigrationInventory, applicationMigrationOwnerInventory } =
      await import('../../app/scripts/application-migration-inventory.mts');
    const { readApplicationMigrationRequirements } =
      await import('../../app/scripts/application-migration-runtime.mts');
    const { resolveApplicationMigrationRequirements } =
      await import('../../app/scripts/application-migration-plan.mts');
    const { materializeApplicationMigrationProvider } =
      await import('../../app/scripts/application-migration-publication.mts');
    const intentFile = 'topology/application-release-intent.json';
    const source = readFileSync(`${process.env.RUNNER_TEMP}/zerops.yaml`, 'utf8');
    await Effect.runPromise(
      Effect.gen(function* () {
        const inventory = applicationMigrationOwnerInventory(yield* loadApplicationMigrationInventory());
        const requirements = yield* readApplicationMigrationRequirements(intentFile);
        const owners = yield* resolveApplicationMigrationRequirements(requirements, inventory);
        // Only the locked publisher can decide which mode is needed against a real database.
        if (owners.length) {
          for (const verifyOnly of [true, false]) {
            yield* materializeApplicationMigrationProvider(source, { intentFile, verifyOnly });
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  },
);
