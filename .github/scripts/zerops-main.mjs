import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const nativeId = (value) => typeof value === 'string' && /^[a-zA-Z0-9]{22}$/.test(value);

// Check service-local key names, never log or copy user data. Values still need operator verification.
const requiredKeys = new Map([
  [
    'migrator',
    [
      'ASSORTMENT_DB_PASSWORD',
      'PARTY_REGISTRY_DB_PASSWORD',
      'PARTY_REGISTRY_WORKER_DB_PASSWORD',
      'SHELL_GATEWAY_ISSUER_DB_PASSWORD',
    ],
  ],
  [
    'spicedb',
    [
      'SPICEDB_DATABASE_PASSWORD',
      'SPICEDB_GRPC_PRESHARED_KEY',
      'SPICEDB_GRPC_TLS_CERT',
      'SPICEDB_GRPC_TLS_KEY',
      'SPICEDB_HTTP_TLS_CERT',
      'SPICEDB_HTTP_TLS_KEY',
    ],
  ],
  [
    'shellsuperapp',
    ['BETTER_AUTH_SECRET', 'BETTER_AUTH_URL', 'BETTER_AUTH_TRUSTED_ORIGINS', 'ONTOS_GATEWAY_PRIVATE_JWK'],
  ],
  ['outbox-worker-host', []],
]);

// The project list is the sole source of service IDs. Never accept individual target overrides.
function targets(projectId, inventory, setups) {
  const services = new Map(inventory.list.map((service) => [service.name, service]));
  const names = setups.map((setup) => setup.replaceAll('-', ''));
  if (
    inventory.total !== inventory.list.length ||
    services.size !== inventory.total ||
    services.size !== names.length + 1 ||
    new Set(names).size !== names.length ||
    new Set(inventory.list.map((service) => service.id)).size !== services.size ||
    inventory.list.some(
      (service) => service.projectId !== projectId || service.isSystem !== false || !nativeId(service.id),
    )
  ) {
    throw new Error('Expected exactly the main service inventory in one project');
  }
  const database = services.get('db18');
  if (database?.status !== 'ACTIVE' || database.subdomainAccess !== false) {
    throw new Error('Expected a private, active db18');
  }
  return setups.map((setup, index) => {
    const service = services.get(names[index]);
    const internal = ['migrator', 'spicedb', 'outbox-worker-host'].includes(setup);
    if (
      !service ||
      !['READY_TO_DEPLOY', 'ACTIVE'].includes(service.status) ||
      (internal && service.subdomainAccess !== false)
    ) {
      throw new Error(`Missing, unavailable or exposed main service: ${setup}`);
    }
    const keys = new Set(service.userData?.map((item) => item.key));
    for (const key of requiredKeys.get(setup) ?? ['ONTOS_GATEWAY_PUBLIC_JWKS']) {
      if (!keys.has(key)) throw new Error(`Missing ${key} on ${setup}`);
    }
    return { setup, id: service.id, previous: service.activeAppVersion?.id };
  });
}

export async function deploy(env, plan, get, push) {
  const { MAIN_ZEROPS_PROJECT_ID: projectId, MAIN_ZEROPS_TOKEN: token, GITHUB_SHA: sha } = env;
  if (
    env.GITHUB_REPOSITORY !== 'TechsioCZ/ontos' ||
    env.GITHUB_EVENT_NAME !== 'push' ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    !nativeId(projectId) ||
    !token?.trim()
  ) {
    throw new Error('Require a main push, MAIN_ZEROPS_PROJECT_ID and MAIN_ZEROPS_TOKEN');
  }
  const setups = plan.phases.map((phase) => phase.stageSetup);
  if (
    plan.comparison.mode !== 'full' ||
    plan.comparison.headRevision !== sha ||
    setups[0] !== 'migrator' ||
    setups[1] !== 'spicedb' ||
    setups.length < 5 ||
    setups.at(-2) !== 'outbox-worker-host' ||
    setups.at(-1) !== 'shellsuperapp' ||
    setups
      .slice(2, -2)
      .some(
        (name) => !/^[a-z][a-z0-9-]+$/.test(name) || name.endsWith('-worker') || ['cloudflared', 'db18'].includes(name),
      )
  ) {
    throw new Error('Expected a full main Node plan for the pushed commit');
  }
  const project = await get(`/project/${projectId}`);
  if (
    project.id !== projectId ||
    project.name !== 'ontos-main' ||
    project.status !== 'ACTIVE' ||
    !Array.isArray(project.tagList) ||
    !project.tagList.includes('main-autodeploy')
  ) {
    throw new Error('Expected the active, explicitly tagged ontos-main project');
  }
  const inventory = await get(`/project/${projectId}/service-stack?isSystem=false&limit=100`);
  for (const { setup, id, previous } of targets(projectId, inventory, setups)) {
    console.log(`Building and deploying ${setup} at ${sha}`);
    push([
      'push',
      '--project-id',
      projectId,
      '--service-id',
      id,
      '--setup',
      setup,
      '--version-name',
      sha,
      '--zerops-yaml-path',
      join(env.RUNNER_TEMP, 'main-plan/zerops.yaml'),
      '--workspace-state',
      'clean',
      '--deploy-git-folder',
      '--disable-logs',
    ]);
    const service = await get(`/service-stack/${id}`);
    const version = service.activeAppVersion;
    if (
      service.id !== id ||
      service.projectId !== projectId ||
      service.status !== 'ACTIVE' ||
      version?.status !== 'ACTIVE' ||
      version.serviceStackId !== id ||
      version.projectId !== projectId ||
      !nativeId(version.id) ||
      version.source !== 'CLI' ||
      version.id === previous
    ) {
      throw new Error(`No new active version for ${setup}`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RUNNER_TEMP, MAIN_ZEROPS_TOKEN, GITHUB_SHA, HOME, PATH } = process.env;
  if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== GITHUB_SHA) {
    throw new Error('Checkout is not the pushed revision');
  }
  const plan = JSON.parse(readFileSync(join(RUNNER_TEMP, 'main-plan/plan.json'), 'utf8'));
  await deploy(
    process.env,
    plan,
    async (path) => {
      // Provider responses can contain user data. Never print them or forward credentials on redirects.
      const response = await fetch(`https://api.app-prg1.zerops.io/api/rest/public${path}`, {
        headers: { Authorization: `Bearer ${MAIN_ZEROPS_TOKEN}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Zerops read failed: HTTP ${response.status}`);
      return response.json().catch(() => {
        throw new Error('Invalid Zerops response');
      });
    },
    (args) =>
      execFileSync(join(RUNNER_TEMP, 'zcli'), args, {
        env: { HOME, PATH, CI: 'true', ZEROPS_TOKEN: MAIN_ZEROPS_TOKEN },
        stdio: 'ignore',
      }),
  );
}
