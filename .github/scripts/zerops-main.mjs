import { pathToFileURL } from 'node:url';

const nativeId = (value) => typeof value === 'string' && /^[a-zA-Z0-9]{22}$/.test(value);
const sourceUrl = 'ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL';
const readToken = 'ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN';
const internal = new Set(['migrator', 'spicedb', 'outbox-worker-host']);
const requiredKeys = new Map([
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

function checkServices(projectId, inventory, plan) {
  const services = new Map(inventory.list.map((service) => [service.name, service]));
  const names = plan.setups.map((setup) => setup.replaceAll('-', ''));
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
  if (!plan.migratorKeys.length) throw new Error('Missing migrator key inventory');
  for (const setup of plan.setups) {
    const service = services.get(setup.replaceAll('-', ''));
    // Never start a stopped migrator here: that could execute an old version outside the lock.
    // A retired module remains registered and stopped. Reintroducing it requires a fresh push.
    const allowed = setup === 'migrator' ? ['READY_TO_DEPLOY', 'STOPPED'] : ['READY_TO_DEPLOY', 'ACTIVE'];
    if (!internal.has(setup) && setup !== 'shellsuperapp') allowed.push('STOPPED');
    if (!service || !allowed.includes(service.status) || (internal.has(setup) && service.subdomainAccess !== false)) {
      throw new Error(`Missing, unavailable or exposed main service: ${setup}`);
    }
  }
  return services;
}

// The stack summary contains system defaults, not the service's configured vault.
async function checkServiceKeys(get, service, setup, plan) {
  const keys = new Set();
  let expected;
  do {
    const { list, total, count, offset } = await get(
      `/service-stack/${service.id}/user-data?limit=100&offset=${keys.size}&sort=key`,
    );
    expected ??= total;
    if (
      !Array.isArray(list) ||
      !Number.isSafeInteger(total) ||
      expected !== total ||
      offset !== keys.size ||
      count !== list.length ||
      count < 1 ||
      offset + count > total
    ) {
      throw new Error(`Incomplete service variables on ${setup}`);
    }
    for (const { key, projectId, serviceStackId } of list) {
      if (
        projectId !== service.projectId ||
        serviceStackId !== service.id ||
        typeof key !== 'string' ||
        keys.has(key)
      ) {
        throw new Error(`Foreign or duplicate service variable on ${setup}`);
      }
      keys.add(key);
    }
  } while (keys.size < expected);
  if (keys.has(sourceUrl) || keys.has(readToken)) throw new Error(`Unexpected composition override on ${setup}`);
  const required =
    setup === 'migrator' ? plan.migratorKeys : (requiredKeys.get(setup) ?? ['ONTOS_GATEWAY_PUBLIC_JWKS']);
  const missing = required.filter((key) => !keys.has(key));
  if (missing.length) throw new Error(`Missing on ${setup}: ${missing.join(', ')}`);
}

// No provider response or runtime credential may leave this runner. The env-file is requested masked.
function variable(envFile, key) {
  const prefix = `${key}=`;
  const lines = envFile.split('\n').filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) throw new Error(`Missing or ambiguous project variable: ${key}`);
  return lines[0]
    .slice(prefix.length)
    .trim()
    .replace(/^"(.*)"$/, '$1');
}

// A fresh service has no deployed port yet. Its registered template and the reviewed
// production recipe determine the same URL both before and after the first push.
function origin(envFile, name, port) {
  const value = variable(envFile, 'zeropsSubdomainString').replaceAll('\\${', '${');
  if (
    value !== 'https://${hostname}-1e7a-${port}.prg1.zerops.app' ||
    !/^[a-z0-9]+$/.test(name) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error(`Missing or invalid automatic origin for ${name}`);
  }
  return `${value.replace('${hostname}', name).replace('${port}', String(port))}/`;
}

export async function inspect(env, plan, get) {
  const { MAIN_ZEROPS_PROJECT_ID: projectId, MAIN_ZEROPS_READ_TOKEN: token, GITHUB_SHA: sha } = env;
  if (
    env.GITHUB_REPOSITORY !== 'TechsioCZ/ontos' ||
    env.GITHUB_EVENT_NAME !== 'push' ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    sha !== plan.sha ||
    projectId !== 'UaSxKjiwQJAAjdugIQq5ZQ' ||
    !/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[a-f0-9]{32}\/storage\/kv\/namespaces\/[a-f0-9]{32}\/values\/active$/.test(
      env.MAIN_COMPOSITION_URL,
    ) ||
    !token?.trim()
  ) {
    throw new Error(
      'Require the planned main push, MAIN_ZEROPS_PROJECT_ID, MAIN_COMPOSITION_URL and MAIN_ZEROPS_READ_TOKEN',
    );
  }
  const project = await get(`/project/${projectId}`);
  if (
    project.id !== projectId ||
    project.name !== 'OntOS - PROD' ||
    project.status !== 'ACTIVE' ||
    !Array.isArray(project.tagList) ||
    !project.tagList.includes('main-autodeploy')
  ) {
    throw new Error('Expected the active, explicitly tagged OntOS - PROD project');
  }
  const inventory = await get(`/project/${projectId}/service-stack?isSystem=false&limit=100`);
  const services = checkServices(projectId, inventory, plan);
  // Bound requests to Zerops even during a full fleet readback.
  for (let i = 0; i < plan.setups.length; i += 4) {
    await Promise.all(
      plan.setups
        .slice(i, i + 4)
        .map((setup) => checkServiceKeys(get, services.get(setup.replaceAll('-', '')), setup, plan)),
    );
  }
  const { envFile } = await get(
    `/project/${projectId}/env-file?name=&overrideEnvIsolation=none&userOnly=false&reveal=false`,
  );
  if (variable(envFile, sourceUrl) !== env.MAIN_COMPOSITION_URL || !variable(envFile, readToken)) {
    throw new Error('Expected the separate main KV source and a runtime read token');
  }
  const targets = plan.units.map(({ setup, port }) => {
    const service = services.get(setup.replaceAll('-', ''));
    return { setup, serviceId: service.id, baseUrl: origin(envFile, service.name, port) };
  });
  if (!targets.length || new Set(targets.map((t) => t.baseUrl)).size !== targets.length) {
    throw new Error('Expected distinct registered origins for every release unit');
  }
  const serviceIds = Object.fromEntries(
    plan.setups.map((setup) => [setup, services.get(setup.replaceAll('-', '')).id]),
  );
  return { sha, projectId, targets, services: serviceIds };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const targets = await inspect(process.env, JSON.parse(process.env.MAIN_PLAN), async (path) => {
    const response = await fetch(`https://api.app-prg1.zerops.io/api/rest/public${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${process.env.MAIN_ZEROPS_READ_TOKEN}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Zerops read failed: HTTP ${response.status}`);
    return response.json().catch(() => {
      throw new Error('Invalid Zerops response');
    });
  });
  console.log(JSON.stringify(targets));
}
