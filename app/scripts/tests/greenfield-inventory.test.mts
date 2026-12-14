import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from '@rstest/core';
import { Schema } from 'effect';
import { parse } from 'yaml';
import {
  DeploymentRecipes,
  MAIN_PROJECT,
  MAIN_NAMESPACE,
  Project,
  Services,
  SOURCE,
  allowsMainRun,
  inspectInventory,
  matchesDatabase,
  matchesNamespace,
  proofDocument,
} from '../greenfield-inventory.mts';

const source = `https://api.cloudflare.com/client/v4/accounts/${'a'.repeat(32)}/storage/kv/namespaces/${MAIN_NAMESPACE}/values/active`;
const recipes = Schema.decodeUnknownSync(DeploymentRecipes)(
  parse(readFileSync(new URL('../../zerops.yaml', import.meta.url), 'utf8')),
);
const identity = { database: 'main', oid: '42', cluster: '100', user: 'admin' };
function fixture() {
  const names = [
    'db18',
    ...recipes.zerops
      .map((r) => r.setup)
      .filter((setup) => setup !== 'cloudflared' && !setup.endsWith('-worker'))
      .map((setup) => setup.replaceAll('-', '')),
  ];
  const list = names.map((name, i) => ({
    name,
    id: String(i).padStart(22, '0'),
    isSystem: false as const,
    projectId: MAIN_PROJECT as typeof MAIN_PROJECT,
    status: i ? 'READY_TO_DEPLOY' : 'ACTIVE',
    subdomainAccess: false,
    userData: [{ key: 'test' }],
  }));
  const env = [
    `${SOURCE}="${source}"`,
    'ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN="masked"',
    ...names.map((name) => `${name}_zeropsSubdomainString="https://${name}-1e7a-\\\${port}.prg1.zerops.app"`),
  ].join('\n');
  return { recipes, source, env, inventory: { list, total: list.length }, fresh: true };
}

test('requires the one tagged project and the pinned namespace, not just a successful empty result', () => {
  const project = { id: MAIN_PROJECT, name: 'OntOS - PROD', status: 'ACTIVE', tagList: ['main-autodeploy'] };
  assert.ok(Schema.is(Project)(project));
  for (const change of [{ id: 'x'.repeat(22) }, { name: 'ontos-main' }, { status: 'STOPPED' }, { tagList: [] }])
    assert.ok(!Schema.is(Project)({ ...project, ...change }));
  const namespace = { success: true, errors: [], result: { id: MAIN_NAMESPACE } } as const;
  const empty = { success: true, errors: [], result: [], result_info: { count: 0 } } as const;
  assert.ok(matchesNamespace(source, namespace, empty, false));
  assert.ok(!matchesNamespace(source, namespace, empty, true));
  assert.ok(!matchesNamespace(source, namespace, { ...empty, result_info: { count: 0, cursor: 'next' } }, false));
  const other = 'b'.repeat(32);
  assert.ok(
    !matchesNamespace(source.replace(MAIN_NAMESPACE, other), { ...namespace, result: { id: other } }, empty, false),
  );
  const active = { ...empty, result: [{ name: 'active' }], result_info: { count: 1 } };
  assert.ok(matchesNamespace(source, namespace, active, true));
  assert.ok(!matchesNamespace(source, namespace, active, false));
  assert.ok(!matchesNamespace(source, namespace, { ...active, result: [{ name: 'legacy' }] }, true));
});

test('only the exact native port template and single HTTP port determine the registered origin', () => {
  const f = fixture();
  for (const env of [f.env, f.env.replaceAll('\\${port}', '${port}')]) {
    const services = inspectInventory({ ...f, env });
    assert.equal(
      services?.find((s) => s.name === 'shellsuperapp')?.origin,
      'https://shellsuperapp-1e7a-3020.prg1.zerops.app/',
    );
    assert.equal(
      services?.find((s) => s.name === 'partyregistry')?.origin,
      'https://partyregistry-1e7a-4102.prg1.zerops.app/',
    );
  }
  for (const env of [
    f.env.replaceAll('zeropsSubdomainString', 'zeropsSubdomain'),
    f.env.replace('shellsuperapp-1e7a-', 'other-1e7a-'),
    f.env.replaceAll('1e7a', 'other'),
    f.env.replaceAll('\\${port}', '3020'),
    f.env.replaceAll('.prg1.', '.prg2.'),
    f.env + '\n' + f.env,
  ]) {
    assert.equal(inspectInventory({ ...f, env }), undefined);
  }
  for (const ports of [
    [],
    [{ port: 3020, httpSupport: false }],
    [
      { port: 3020, httpSupport: true },
      { port: 4000, httpSupport: true },
    ],
  ]) {
    assert.equal(
      inspectInventory({
        ...f,
        recipes: { zerops: recipes.zerops.map((r) => (r.setup === 'shellsuperapp' ? { ...r, run: { ports } } : r)) },
      }),
      undefined,
    );
  }
});

test('complete dormant inventory at enrollment; subsequent lifecycle must match the published target', () => {
  const f = fixture();
  const { list } = f.inventory;
  const shell = list.find((s) => s.name === 'shellsuperapp')!;
  const before = inspectInventory(f)!;
  assert.ok(before.length > 10);
  assert.ok(!Schema.is(Services)({ ...f.inventory, list: [...list, { ...shell, projectId: 'x'.repeat(22) }] }));
  for (const change of [
    { status: 'STOPPED' },
    { status: 'ACTIVE' },
    { id: list[0]!.id },
    { name: 'unknown' },
    { activeAppVersion: { id: 'b'.repeat(22) } },
    { userData: [{ key: SOURCE }] },
  ]) {
    assert.equal(
      inspectInventory({
        ...f,
        inventory: { ...f.inventory, list: list.map((s) => (s === shell ? { ...s, ...change } : s)) },
      }),
      undefined,
    );
  }
  assert.equal(inspectInventory({ ...f, inventory: { ...f.inventory, total: list.length + 1 } }), undefined);
  assert.equal(inspectInventory({ ...f, migrator: { projectId: MAIN_PROJECT, serviceId: shell.id } }), undefined);
  for (const s of list) {
    if (['shellsuperapp', 'spicedb', 'catalog', 'outboxworkerhost'].includes(s.name)) s.status = 'ACTIVE';
    if (s.name === 'migrator') s.status = 'STOPPED';
  }
  const target = {
    modules: [
      {
        deployment: { appId: 'catalog' },
        backend: { transport: 'node-http', baseUrl: 'https://catalog-1e7a-4105.prg1.zerops.app/' },
      },
    ],
  };
  const after = inspectInventory({ ...f, fresh: false, target });
  assert.deepEqual(after, before);
  assert.equal(inspectInventory({ ...f, fresh: false, target: { modules: [] } }), undefined);
  target.modules[0]!.backend.baseUrl = 'https://other.invalid/';
  assert.equal(inspectInventory({ ...f, fresh: false, target }), undefined);
  const proof = proofDocument(identity, source, before);
  assert.ok(!proof.document.includes('masked'));
  assert.notEqual(proofDocument({ ...identity, cluster: '200' }, source, before).digest, proof.digest);
  shell.id = 'X'.repeat(22);
  assert.notEqual(proofDocument(identity, source, inspectInventory({ ...f, fresh: false })!).digest, proof.digest);
});

test('db18 service-scoped generated values must bind both native connection identities and be unmasked', () => {
  const env = [
    'hostname="db18"',
    'port="5432"',
    'superUser="admin"',
    'superUserPassword="a@:/%#?="',
    'password="rt"',
    'dbName="main"',
  ].join('\r\n');
  const admin = new URL('postgresql://admin:a%40%3A%2F%25%23%3F%3D@10.0.0.2:5432/main');
  const runtime = new URL('postgresql://ontos_runtime:rt@10.0.0.2:5432/main');
  assert.ok(matchesDatabase(env, admin, runtime, 'main', 'admin'));
  for (const text of [
    env.replace('a@:/%#?=', 'REDACTED'),
    env.replace('rt"', '****"'),
    env.replace('db18', 'other'),
    env.replace('5432', '6432'),
    env + '\nport=5432',
  ]) {
    assert.ok(!matchesDatabase(text, admin, runtime, 'main', 'admin'));
  }
  assert.ok(!matchesDatabase(env, admin, runtime, 'legacy', 'admin'));
  assert.ok(!matchesDatabase(env, admin, new URL(runtime.href + '?host=legacy'), 'main', 'admin'));
});

test('only a MAIN push can enroll; renewal needs an already published binding', () => {
  const allowed = (event: string, published: boolean) =>
    allowsMainRun('TechsioCZ/ontos', 'refs/heads/main', event, published);
  assert.ok(allowed('push', false));
  assert.ok(allowed('schedule', true));
  for (const event of ['', 'schedule', 'workflow_dispatch', 'pull_request']) assert.ok(!allowed(event, false));
  assert.ok(!allowsMainRun('TechsioCZ/ontos', 'refs/heads/demo/sales-crm', 'push', false));
  assert.ok(!allowsMainRun('other/ontos', 'refs/heads/main', 'push', false));
});
