import { createHash } from 'node:crypto';
import { Schema } from 'effect';

// A single reviewed exception, not an operator-supplied list of "empty" projects.
export const MAIN_PROJECT = 'UaSxKjiwQJAAjdugIQq5ZQ';
export const SOURCE = 'ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL';
const READ_TOKEN = 'ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN';
export const MAIN_NAMESPACE = '0f24634146d14506b6f2333b6069600d';
const privateServices = new Set(['db18', 'migrator', 'spicedb', 'outboxworkerhost']);
const nativeId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9]{22}$/u));
export const Project = Schema.Struct({
  id: Schema.Literal(MAIN_PROJECT),
  name: Schema.Literal('OntOS - PROD'),
  status: Schema.Literal('ACTIVE'),
  tagList: Schema.Array(Schema.String).check(Schema.makeFilter((tags) => tags.includes('main-autodeploy'))),
});
export const Services = Schema.Struct({
  total: Schema.Int,
  list: Schema.Array(
    Schema.Struct({
      id: nativeId,
      projectId: Schema.Literal(MAIN_PROJECT),
      isSystem: Schema.Literal(false),
      name: Schema.NonEmptyString,
      status: Schema.NonEmptyString,
      subdomainAccess: Schema.Boolean,
      activeAppVersion: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: nativeId }))),
      userData: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({ key: Schema.NonEmptyString })))),
    }),
  ),
});
export const Namespace = Schema.Struct({
  success: Schema.Literal(true),
  errors: Schema.Tuple([]),
  result: Schema.Struct({ id: Schema.NonEmptyString }),
});
export const Keys = Schema.Struct({
  success: Schema.Literal(true),
  errors: Schema.Tuple([]),
  result: Schema.Array(Schema.Struct({ name: Schema.NonEmptyString })),
  result_info: Schema.Struct({ count: Schema.Int, cursor: Schema.optionalKey(Schema.String) }),
});
export const DeploymentRecipes = Schema.Struct({
  zerops: Schema.Array(
    Schema.Struct({
      setup: Schema.NonEmptyString,
      run: Schema.Struct({ ports: Schema.Array(Schema.Struct({ port: Schema.Int, httpSupport: Schema.Boolean })) }),
    }),
  ),
});

// A schedule may recover a file for an already published installation, never bootstrap one.
export function allowsMainRun(repository: string, ref: string, event: string, published: boolean) {
  return (
    repository === 'TechsioCZ/ontos' &&
    ref === 'refs/heads/main' &&
    (event === 'push' || (event === 'schedule' && published))
  );
}

export function matchesNamespace(
  source: string,
  namespace: typeof Namespace.Type,
  keys: typeof Keys.Type,
  published: boolean,
) {
  const id = new URL(source).pathname.split('/')[8];
  return (
    namespace.result.id === id &&
    id === MAIN_NAMESPACE &&
    !keys.result_info.cursor &&
    keys.result_info.count === keys.result.length &&
    (published ? keys.result.length === 1 && keys.result[0]?.name === 'active' : keys.result.length === 0)
  );
}

// The project env file may contain secrets. Never put its content (or parse failures) into errors or receipts.
function variable(text: string, key: string) {
  const lines = text.split('\n').filter((line) => line.startsWith(`${key}=`));
  if (lines.length !== 1) return undefined;
  return lines[0]
    ?.slice(key.length + 1)
    .trim()
    .replace(/^"(.*)"$/u, '$1');
}

export function matchesDatabase(env: string, admin: URL, runtime: URL, database: string, user: string) {
  const generated = (key: string) => {
    const rows = env.split(/\r?\n/u).filter((line) => line.startsWith(`${key}=`));
    const raw = rows[0]?.slice(key.length + 1);
    if (rows.length !== 1 || !raw) return;
    const value: unknown = raw.startsWith('"') ? JSON.parse(raw) : raw;
    return typeof value === 'string' && value.trim() && !/^(?:REDACTED|\*+)$/iu.test(value) ? value : undefined;
  };
  return (
    generated('superUserPassword') === decodeURIComponent(admin.password) &&
    generated('password') === decodeURIComponent(runtime.password) &&
    ['db18', 'db18.zerops'].includes(generated('hostname') ?? '') &&
    generated('superUser') === user &&
    generated('dbName') === database &&
    generated('port') === '5432' &&
    admin.port === '5432' &&
    decodeURIComponent(admin.username) === user &&
    decodeURIComponent(admin.pathname) === `/${database}` &&
    admin.host === runtime.host &&
    admin.pathname === runtime.pathname &&
    runtime.username === 'ontos_runtime' &&
    [admin, runtime].every((url) => url.search === '' && url.hash === '')
  );
}

function originFor(name: string, env: string, recipes: typeof DeploymentRecipes.Type) {
  const template = variable(env, `${name}_zeropsSubdomainString`)?.replace('\\${port}', '${port}');
  if (template !== `https://${name}-1e7a-\${port}.prg1.zerops.app`) return;
  const ports = recipes.zerops
    .find((recipe) => recipe.setup.replaceAll('-', '') === name)
    ?.run.ports.filter((port) => port.httpSupport);
  const port = ports?.[0]?.port;
  if (ports?.length !== 1 || port === undefined || port < 1 || port > 65535) return;
  return `${template.replace('${port}', String(port))}/`;
}

export interface GreenfieldTarget {
  readonly modules: readonly {
    readonly deployment: { readonly appId: string };
    readonly backend: { readonly transport: string; readonly baseUrl: string };
  }[];
}

/** Host-mode placement is not release selection. Pin every service ID, including dormant slots. */
export function inspectInventory(input: {
  readonly recipes: typeof DeploymentRecipes.Type;
  readonly inventory: typeof Services.Type;
  readonly env: string;
  readonly source: string;
  readonly fresh: boolean;
  readonly target?: GreenfieldTarget;
  readonly migrator?: { readonly projectId: string; readonly serviceId: string };
}) {
  const {
    inventory: { list, total },
    env,
    source,
    fresh,
    target,
    migrator,
  } = input;
  const names = [
    'db18',
    ...input.recipes.zerops
      .map((r) => r.setup)
      .filter((setup) => setup !== 'cloudflared' && !setup.endsWith('-worker'))
      .map((setup) => setup.replaceAll('-', '')),
  ].sort();
  const byName = new Map(list.map((service) => [service.name, service]));
  if (
    total !== list.length ||
    total !== names.length ||
    byName.size !== total ||
    new Set(names).size !== total ||
    new Set(list.map((s) => s.id)).size !== total ||
    !names.includes('shellsuperapp') ||
    [...privateServices].some((name) => !byName.has(name)) ||
    variable(env, SOURCE) !== source ||
    !variable(env, READ_TOKEN) ||
    (migrator && (migrator.projectId !== MAIN_PROJECT || byName.get('migrator')?.id !== migrator.serviceId))
  )
    return;
  const origins = new Map<string, string>();
  const services = [];
  for (const name of names) {
    const service = byName.get(name);
    if (
      !service ||
      (privateServices.has(name) && service.subdomainAccess) ||
      service.userData?.some(
        ({ key }) => key === SOURCE || key === READ_TOKEN || key === 'DATABASE_URL' || key === 'DATABASE_ADMIN_URL',
      )
    )
      return;
    if (name === 'db18') {
      if (service.status !== 'ACTIVE') return;
    } else if (service.status === 'READY_TO_DEPLOY') {
      if (service.activeAppVersion != null) return;
    } else if (fresh || service.status !== (name === 'migrator' ? 'STOPPED' : 'ACTIVE')) return;
    if (!privateServices.has(name)) {
      const origin = originFor(name, env, input.recipes);
      if (!origin) return;
      origins.set(name, origin);
    }
    services.push({ name, id: service.id, origin: origins.get(name) });
  }
  if (new Set(origins.values()).size !== origins.size) return;
  if (target) {
    const running = new Set(['db18', 'spicedb', 'outboxworkerhost', 'shellsuperapp']);
    for (const { deployment, backend } of target.modules) {
      const name = deployment.appId.replaceAll('-', '');
      if (running.has(name) || backend.transport !== 'node-http' || origins.get(name) !== backend.baseUrl) return;
      running.add(name);
    }
    if (
      list.some(
        (s) => s.status !== (s.name === 'migrator' ? 'STOPPED' : running.has(s.name) ? 'ACTIVE' : 'READY_TO_DEPLOY'),
      )
    )
      return;
  }
  return services;
}

export function proofDocument(
  identity: { readonly database: string; readonly oid: string; readonly cluster: string; readonly user: string },
  source: string,
  services: NonNullable<ReturnType<typeof inspectInventory>>,
) {
  const { database, oid, cluster, user } = identity;
  const document =
    JSON.stringify({
      version: 1,
      environment: 'production',
      project: MAIN_PROJECT,
      database,
      oid,
      cluster,
      user,
      source,
      services,
    }) + '\n';
  return { document, digest: createHash('sha256').update(document).digest('hex') };
}
