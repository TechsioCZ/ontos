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
  decodeEnrolledPlacement,
  inspectEnrolledInventory,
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
const escapedHostname = `\\\${hostname}`;
const escapedPort = `\\\${port}`;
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
    `zeropsSubdomainString="https://${escapedHostname}-1e7a-${escapedPort}.prg1.zerops.app"`,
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

it('only the exact native project template and single HTTP port determine the registered origin', () => {
  const f = fixture();
  for (const env of [f.env, f.env.replaceAll('\\${', '${')]) {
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
    f.env.replace(escapedHostname, 'shellsuperapp'),
    f.env.replace('zeropsSubdomainString', 'shellsuperapp_zeropsSubdomainString'),
    f.env.replaceAll('1e7a', 'other'),
    f.env.replaceAll(escapedPort, '3020'),
    f.env.replaceAll('.prg1.', '.prg2.'),
    `${f.env}\nzeropsSubdomainString=duplicate`,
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

const deployCatalog = (list: ReturnType<typeof fixture>['inventory']['list']) => {
  for (const s of list) {
    if (['shellsuperapp', 'spicedb', 'catalog', 'outboxworkerhost'].includes(s.name)) {
      s.status = 'ACTIVE';
    }
    if (s.name === 'migrator') {
      s.status = 'STOPPED';
    }
  }
  return {
    modules: [
      {
        backend: { baseUrl: 'https://catalog-1e7a-4105.prg1.zerops.app/', transport: 'node-http' },
        deployment: { appId: 'catalog' },
      },
    ],
  };
};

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
  const target = deployCatalog(list);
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

it('decodes only canonical, complete enrollment documents with unique native bindings', () => {
  const services = inspectInventory(fixture());
  assert.isDefined(services);
  const { document } = proofDocument(identity, source, services);
  assert.deepStrictEqual(decodeEnrolledPlacement(document), services);
  const [first, second] = services;
  assert.isDefined(first);
  assert.isDefined(second);
  for (const invalid of [
    '{',
    document.trim(),
    document.replace(MAIN_PROJECT, 'X'.repeat(22)),
    document.replace(first.id, second.id),
    document.replace('catalog-1e7a-4105.', 'catalog-1e7a-65536.'),
    document.replace('catalog-1e7a-', 'other-1e7a-'),
    proofDocument(identity, source, services.toReversed()).document,
    proofDocument(
      identity,
      source,
      services.filter(({ name }) => name !== 'migrator'),
    ).document,
    proofDocument(
      identity,
      source,
      services.map((s) => (s.name === 'db18' ? { ...s, origin: source } : s)),
    ).document,
  ]) {
    assert.strictEqual(decodeEnrolledPlacement(invalid), undefined);
  }
});

it('renews the approved fleet from enrollment even if a dormant checkout recipe changes', () => {
  const f = fixture();
  const services = inspectInventory(f);
  assert.isDefined(services);
  const proof = proofDocument(identity, source, services);
  const placement = decodeEnrolledPlacement(proof.document);
  assert.isDefined(placement);
  const { env, inventory } = f;
  const target = deployCatalog(inventory.list);
  const proposed = inspectInventory({
    ...f,
    fresh: false,
    recipes: {
      zerops: recipes.zerops.map((r) =>
        r.setup === 'communications' ? { ...r, run: { ports: [{ httpSupport: true, port: 6000 }] } } : r,
      ),
    },
    target,
  });
  assert.isDefined(proposed);
  assert.notStrictEqual(proofDocument(identity, source, proposed).digest, proof.digest);
  const live = { env, inventory, placement, source, target };
  const renewed = inspectEnrolledInventory(live);
  assert.isDefined(renewed);
  assert.deepStrictEqual(proofDocument(identity, source, renewed), proof);
  const [catalog] = target.modules;
  assert.isDefined(catalog);
  catalog.backend.baseUrl = 'https://catalog-1e7a-6000.prg1.zerops.app/';
  assert.strictEqual(inspectEnrolledInventory(live), undefined);
});

it('renewal still pins dormant identities, fleet membership, provider templates and service overrides', () => {
  const f = fixture();
  const placement = inspectInventory(f);
  assert.isDefined(placement);
  const { env, inventory } = f;
  const { list, total } = inventory;
  const live = { env, inventory, placement, source, target: deployCatalog(list) };
  const dormant = list.find(({ name }) => name === 'communications');
  assert.isDefined(dormant);
  assert.strictEqual(inspectEnrolledInventory({ ...live, env: env.replace(escapedHostname, 'unknown') }), undefined);
  assert.strictEqual(
    inspectEnrolledInventory({ ...live, inventory: { list: list.slice(1), total: total - 1 } }),
    undefined,
  );
  for (const change of [
    { id: 'X'.repeat(22) },
    { name: 'catalog' },
    { status: 'ACTIVE' },
    { activeAppVersion: { id: 'V'.repeat(22) } },
    { userData: [{ key: 'DATABASE_URL' }] },
  ]) {
    const changed = list.map((s) => (s === dormant ? { ...s, ...change } : s));
    assert.strictEqual(inspectEnrolledInventory({ ...live, inventory: { list: changed, total } }), undefined);
  }
});

it('a stopped retired module may retain a version but must not run or satisfy a selected slot', () => {
  const f = fixture();
  const placement = inspectInventory(f);
  assert.isDefined(placement);
  const { list, total } = f.inventory;
  const retired = list.find(({ name }) => name === 'symmyintegration');
  assert.isDefined(retired);
  retired.status = 'STOPPED';
  assert.strictEqual(inspectInventory(f), undefined);
  const target = deployCatalog(list);
  const inventory = {
    list: list.map((s) => (s === retired ? { ...s, activeAppVersion: { id: 'V'.repeat(22) } } : s)),
    total,
  };
  const live = { env: f.env, inventory, placement, source, target };
  assert.deepStrictEqual(inspectInventory({ ...f, fresh: false, inventory, target }), placement);
  assert.deepStrictEqual(inspectEnrolledInventory(live), placement);
  const slot = inventory.list.find(({ name }) => name === retired.name);
  assert.isDefined(slot);
  slot.status = 'ACTIVE';
  assert.strictEqual(inspectEnrolledInventory(live), undefined);
  assert.strictEqual(inspectInventory({ ...f, fresh: false, inventory, target }), undefined);
  const origin = placement.find(({ name }) => name === retired.name)?.origin;
  assert.isDefined(origin);
  target.modules.push({
    backend: { baseUrl: origin, transport: 'node-http' },
    deployment: { appId: 'symmy-integration' },
  });
  assert.deepStrictEqual(inspectEnrolledInventory(live), placement);
  slot.status = 'STOPPED';
  assert.strictEqual(inspectEnrolledInventory(live), undefined);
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
