import assert from 'node:assert/strict';
import test from 'node:test';
import { deploy } from './zerops-main.mjs';

const env = {
  GITHUB_REPOSITORY: 'TechsioCZ/ontos',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_SHA: 'a'.repeat(40),
  MAIN_ZEROPS_PROJECT_ID: 'P'.repeat(22),
  MAIN_ZEROPS_TOKEN: 'test',
  RUNNER_TEMP: '/tmp',
};
const setups = ['migrator', 'spicedb', 'party-registry', 'outbox-worker-host', 'shellsuperapp'];
const plan = {
  comparison: { mode: 'full', headRevision: env.GITHUB_SHA },
  phases: setups.map((stageSetup) => ({ stageSetup })),
};
const projectId = env.MAIN_ZEROPS_PROJECT_ID;

function fixture() {
  const project = { id: projectId, name: 'ontos-main', status: 'ACTIVE', tagList: ['main-autodeploy'] };
  const list = ['db18', ...setups].map((setup, i) => ({
    id: String(i).repeat(22),
    name: setup.replaceAll('-', ''),
    projectId,
    isSystem: false,
    status: i ? 'READY_TO_DEPLOY' : 'ACTIVE',
    subdomainAccess: false,
    userData: [],
  }));
  const keys = [
    [],
    [
      'ASSORTMENT_DB_PASSWORD',
      'PARTY_REGISTRY_DB_PASSWORD',
      'PARTY_REGISTRY_WORKER_DB_PASSWORD',
      'SHELL_GATEWAY_ISSUER_DB_PASSWORD',
    ],
    [
      'SPICEDB_DATABASE_PASSWORD',
      'SPICEDB_GRPC_PRESHARED_KEY',
      'SPICEDB_GRPC_TLS_CERT',
      'SPICEDB_GRPC_TLS_KEY',
      'SPICEDB_HTTP_TLS_CERT',
      'SPICEDB_HTTP_TLS_KEY',
    ],
    ['ONTOS_GATEWAY_PUBLIC_JWKS'],
    [],
    ['BETTER_AUTH_SECRET', 'BETTER_AUTH_URL', 'BETTER_AUTH_TRUSTED_ORIGINS', 'ONTOS_GATEWAY_PRIVATE_JWK'],
  ];
  list.forEach((service, i) => {
    service.userData = keys[i].map((key) => ({ key }));
  });
  const pushed = [];
  const get = async (path) => {
    if (path === `/project/${projectId}`) return project;
    if (path === `/project/${projectId}/service-stack?isSystem=false&limit=100`) return { list, total: list.length };
    const id = pushed.at(-1).id;
    assert.equal(path, `/service-stack/${id}`);
    return {
      projectId,
      id,
      status: 'ACTIVE',
      activeAppVersion: { projectId, serviceStackId: id, status: 'ACTIVE', id: 'V'.repeat(22), source: 'CLI' },
    };
  };
  const push = (args) => {
    const flag = (name) => args[args.indexOf(name) + 1];
    assert.equal(flag('--project-id'), projectId);
    assert.equal(flag('--workspace-state'), 'clean');
    assert.equal(flag('--version-name'), env.GITHUB_SHA);
    assert.ok(args.includes('--deploy-git-folder') && !args.includes('--no-wait'));
    pushed.push({ setup: flag('--setup'), id: flag('--service-id') });
  };
  return { project, list, pushed, get, push };
}

test('no credentials, non-main event or wrong plan: no provider calls', async () => {
  let calls = 0;
  const unexpected = () => {
    calls++;
  };
  for (const override of [
    { MAIN_ZEROPS_PROJECT_ID: '' },
    { MAIN_ZEROPS_TOKEN: '', ZEROPS_TOKEN: 'other' },
    { GITHUB_REF: 'refs/heads/other' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_SHA: 'b'.repeat(40) },
  ]) {
    await assert.rejects(deploy({ ...env, ...override }, plan, unexpected, unexpected));
  }
  assert.equal(calls, 0);
});

test('reject the entire rollout before migrations even if only the last service is wrong', async () => {
  for (const change of [
    (f) => {
      f.project.name = 'other';
    },
    (f) => {
      f.project.tagList = [];
    },
    (f) => f.list.pop(),
    (f) => {
      f.list.at(-1).projectId = 'X'.repeat(22);
    },
    (f) => {
      f.list.at(-1).userData = [];
    },
    (f) => {
      f.list.at(-1).id = f.list[1].id;
    },
    (f) => {
      f.list[1].subdomainAccess = true;
    },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(deploy(env, plan, f.get, f.push));
    assert.deepEqual(f.pushed, []);
  }
});

test('use project service IDs in plan order and stop on stale readback', async () => {
  const f = fixture();
  await deploy(env, plan, f.get, f.push);
  assert.deepEqual(
    f.pushed,
    setups.map((setup, i) => ({ setup, id: f.list[i + 1].id })),
  );
  f.pushed.length = 0;
  f.list[1].activeAppVersion = { id: 'V'.repeat(22) };
  await assert.rejects(deploy(env, plan, f.get, f.push), /No new active version/);
  assert.equal(f.pushed.length, 1);
});
