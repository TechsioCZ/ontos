import { readFileSync } from 'node:fs';

import { Schema } from 'effect';
import { assert, it } from 'effect-rstest';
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
  parse(readFileSync(new URL('../../zerops.yaml', import.meta.url), 'utf-8')),
);
const identity = { cluster: '100', database: 'main', oid: '42', user: 'admin' };
const portPlaceholder = `\${port}`;
const escapedPort = `\\${portPlaceholder}`;
const fixture = () => {
  const names = [
    'db18',
    ...recipes.zerops
      .map((r) => r.setup)
      .filter((setup) => setup !== 'cloudflared' && !setup.endsWith('-worker'))
      .map((setup) => setup.replaceAll('-', '')),
  ];
  const list = names.map(
    (name, i) =>
      ({
        id: String(i).padStart(22, '0'),
        isSystem: false,
        name,
        projectId: MAIN_PROJECT,
        status: i === 0 ? 'ACTIVE' : 'READY_TO_DEPLOY',
        subdomainAccess: false,
        userData: [{ key: 'test' }],
      }) satisfies (typeof Services.Type)['list'][number],
  );
  const env = [
    `${SOURCE}="${source}"`,
    'ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN="masked"',
    ...names.map((name) => `${name}_zeropsSubdomainString="https://${name}-1e7a-${escapedPort}.prg1.zerops.app"`),
  ].join('\n');
  return { env, fresh: true, inventory: { list, total: list.length }, recipes, source };
};

it('requires the one tagged project and the pinned namespace, not just a successful empty result', () => {
  const project = { id: MAIN_PROJECT, name: 'OntOS - PROD', status: 'ACTIVE', tagList: ['main-autodeploy'] };
  assert.ok(Schema.is(Project)(project));
  for (const change of [{ id: 'x'.repeat(22) }, { name: 'ontos-main' }, { status: 'STOPPED' }, { tagList: [] }]) {
    assert.ok(!Schema.is(Project)({ ...project, ...change }));
  }
  const namespace = { errors: [], result: { id: MAIN_NAMESPACE }, success: true } as const;
  const empty = { errors: [], result: [], result_info: { count: 0 }, success: true } as const;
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

it('only the exact native port template and single HTTP port determine the registered origin', () => {
  const f = fixture();
  for (const env of [f.env, f.env.replaceAll(escapedPort, portPlaceholder)]) {
    const services = inspectInventory({ ...f, env });
    assert.strictEqual(
      services?.find((s) => s.name === 'shellsuperapp')?.origin,
      'https://shellsuperapp-1e7a-3020.prg1.zerops.app/',
    );
    assert.strictEqual(
      services?.find((s) => s.name === 'partyregistry')?.origin,
      'https://partyregistry-1e7a-4102.prg1.zerops.app/',
    );
  }
  for (const env of [
    f.env.replaceAll('zeropsSubdomainString', 'zeropsSubdomain'),
    f.env.replace('shellsuperapp-1e7a-', 'other-1e7a-'),
    f.env.replaceAll('1e7a', 'other'),
    f.env.replaceAll(escapedPort, '3020'),
    f.env.replaceAll('.prg1.', '.prg2.'),
    `${f.env}\n${f.env}`,
  ]) {
    assert.strictEqual(inspectInventory({ ...f, env }), undefined);
  }
  for (const ports of [
    [],
    [{ httpSupport: false, port: 3020 }],
    [
      { httpSupport: true, port: 3020 },
      { httpSupport: true, port: 4000 },
    ],
  ]) {
    assert.strictEqual(
      inspectInventory({
        ...f,
        recipes: { zerops: recipes.zerops.map((r) => (r.setup === 'shellsuperapp' ? { ...r, run: { ports } } : r)) },
      }),
      undefined,
    );
  }
});

it('requires service user data but accepts dormant services without an active version', () => {
  const { inventory } = fixture();
  const [service] = inventory.list;
  assert.isDefined(service);
  const { userData, ...withoutData } = service;
  const valid = Schema.is(Services);
  assert.ok(valid(inventory));
  assert.ok(valid({ list: [{ ...withoutData, activeAppVersion: null, userData: [] }], total: 1 }));
  assert.ok(!valid({ list: [withoutData], total: 1 }));
  assert.ok(!valid({ list: [{ ...withoutData, userData: null }], total: 1 }));
  assert.ok(!valid({ list: [{ ...withoutData, userData: userData[0] }], total: 1 }));
});

it('keeps the enrolled v1 proof digest across serialization changes', () => {
  const db = inspectInventory(fixture())?.find(({ name }) => name === 'db18');
  assert.isDefined(db);
  const proof = proofDocument(identity, 'test', [
    { ...db, id: '1' },
    { id: '2', name: 'catalog', origin: 'https://example.test/' },
  ]);
  assert.strictEqual(proof.digest, '2d2e88656719ee27dacfdc503a69f4301cde40344ee06ce726c9ccc291cf9ab3');
});

it('complete dormant inventory at enrollment; subsequent lifecycle must match the published target', () => {
  const f = fixture();
  const { list } = f.inventory;
  const [db] = list;
  assert.isDefined(db);
  const shell = list.find((s) => s.name === 'shellsuperapp');
  assert.isDefined(shell);
  const before = inspectInventory(f);
  assert.isDefined(before);
  assert.ok(before.length > 10);
  assert.ok(!Schema.is(Services)({ ...f.inventory, list: [...list, { ...shell, projectId: 'x'.repeat(22) }] }));
  for (const change of [
    { status: 'STOPPED' },
    { status: 'ACTIVE' },
    { id: db.id },
    { name: 'unknown' },
    { activeAppVersion: { id: 'b'.repeat(22) } },
    { userData: [{ key: SOURCE }] },
  ]) {
    assert.strictEqual(
      inspectInventory({
        ...f,
        inventory: { ...f.inventory, list: list.map((s) => (s === shell ? { ...s, ...change } : s)) },
      }),
      undefined,
    );
  }
  assert.strictEqual(inspectInventory({ ...f, inventory: { ...f.inventory, total: list.length + 1 } }), undefined);
  assert.strictEqual(inspectInventory({ ...f, migrator: { projectId: MAIN_PROJECT, serviceId: shell.id } }), undefined);
  for (const s of list) {
    if (['shellsuperapp', 'spicedb', 'catalog', 'outboxworkerhost'].includes(s.name)) {
      s.status = 'ACTIVE';
    }
    if (s.name === 'migrator') {
      s.status = 'STOPPED';
    }
  }
  const target = {
    modules: [
      {
        backend: { baseUrl: 'https://catalog-1e7a-4105.prg1.zerops.app/', transport: 'node-http' },
        deployment: { appId: 'catalog' },
      },
    ],
  };
  const after = inspectInventory({ ...f, fresh: false, target });
  assert.deepStrictEqual(after, before);
  assert.strictEqual(inspectInventory({ ...f, fresh: false, target: { modules: [] } }), undefined);
  const [catalog] = target.modules;
  assert.isDefined(catalog);
  catalog.backend.baseUrl = 'https://other.invalid/';
  assert.strictEqual(inspectInventory({ ...f, fresh: false, target }), undefined);
  const proof = proofDocument(identity, source, before);
  assert.ok(!proof.document.includes('masked'));
  assert.notStrictEqual(proofDocument({ ...identity, cluster: '200' }, source, before).digest, proof.digest);
  shell.id = 'X'.repeat(22);
  const changed = inspectInventory({ ...f, fresh: false });
  assert.isDefined(changed);
  assert.notStrictEqual(proofDocument(identity, source, changed).digest, proof.digest);
});

it('db18 service-scoped generated values must bind both native connection identities and be unmasked', () => {
  const admin = new URL('postgresql://admin:a%40%3A%2F%25%23%3F%3D@10.0.0.2:5432/main');
  const runtime = new URL('postgresql://ontos_runtime:rt@10.0.0.2:5432/main');
  const env = [
    'hostname="db18"',
    'port="5432"',
    'superUser="admin"',
    `superUserPassword="${decodeURIComponent(admin.password)}"`,
    `password="${runtime.password}"`,
    'dbName="main"',
  ].join('\r\n');
  assert.ok(matchesDatabase(env, admin, runtime, 'main', 'admin'));
  for (const text of [
    env.replace('a@:/%#?=', 'REDACTED'),
    env.replace('rt"', '****"'),
    env.replace('db18', 'other'),
    env.replace('5432', '6432'),
    `${env}\nport=5432`,
  ]) {
    assert.ok(!matchesDatabase(text, admin, runtime, 'main', 'admin'));
  }
  assert.ok(!matchesDatabase(env, admin, runtime, 'legacy', 'admin'));
  assert.ok(!matchesDatabase(env, admin, new URL(`${runtime.href}?host=legacy`), 'main', 'admin'));
});

const allowed = (event: string, published: boolean) =>
  allowsMainRun('TechsioCZ/ontos', 'refs/heads/main', event, published);

it('only a MAIN push can enroll; renewal needs an already published binding', () => {
  assert.ok(allowed('push', false));
  assert.ok(allowed('schedule', true));
  for (const event of ['', 'schedule', 'workflow_dispatch', 'pull_request']) {
    assert.ok(!allowed(event, false));
  }
  assert.ok(!allowsMainRun('TechsioCZ/ontos', 'refs/heads/demo/sales-crm', 'push', false));
  assert.ok(!allowsMainRun('other/ontos', 'refs/heads/main', 'push', false));
});
