import { createHash } from 'node:crypto';

import { Array as EffectArray, Order, Result, Schema } from 'effect';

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
  list: Schema.Array(
    Schema.Struct({
      activeAppVersion: Schema.optionalKey(Schema.toEncoded(Schema.OptionFromNullOr(Schema.Struct({ id: nativeId })))),
      id: nativeId,
      isSystem: Schema.Literal(false),
      name: Schema.NonEmptyString,
      projectId: Schema.Literal(MAIN_PROJECT),
      status: Schema.NonEmptyString,
      subdomainAccess: Schema.Boolean,
      userData: Schema.Array(Schema.Struct({ key: Schema.NonEmptyString })),
    }),
  ),
  total: Schema.Int,
});
export const Namespace = Schema.Struct({
  errors: Schema.Tuple([]),
  result: Schema.Struct({ id: Schema.NonEmptyString }),
  success: Schema.Literal(true),
});
export const Keys = Schema.Struct({
  errors: Schema.Tuple([]),
  result: Schema.Array(Schema.Struct({ name: Schema.NonEmptyString })),
  result_info: Schema.Struct({ count: Schema.Int, cursor: Schema.optionalKey(Schema.String) }),
  success: Schema.Literal(true),
});
export const DeploymentRecipes = Schema.Struct({
  zerops: Schema.Array(
    Schema.Struct({
      run: Schema.Struct({ ports: Schema.Array(Schema.Struct({ httpSupport: Schema.Boolean, port: Schema.Int })) }),
      setup: Schema.NonEmptyString,
    }),
  ),
});

// A schedule may recover a file for an already published installation, never bootstrap one.
export const allowsMainRun = (repository: string, ref: string, event: string, published: boolean) =>
  repository === 'TechsioCZ/ontos' &&
  ref === 'refs/heads/main' &&
  (event === 'push' || (event === 'schedule' && published));

export const matchesNamespace = (
  source: string,
  namespace: typeof Namespace.Type,
  keys: typeof Keys.Type,
  published: boolean,
) => {
  const id = new URL(source).pathname.split('/').at(8);
  return (
    namespace.result.id === id &&
    id === MAIN_NAMESPACE &&
    (keys.result_info.cursor ?? '') === '' &&
    keys.result_info.count === keys.result.length &&
    (published ? keys.result.length === 1 && keys.result[0]?.name === 'active' : keys.result.length === 0)
  );
};

// The project env file may contain secrets. Never put its content (or parse failures) into errors or receipts.
const variable = (text: string, key: string): string | undefined => {
  const lines = text.split('\n').filter((line) => line.startsWith(`${key}=`));
  if (lines.length !== 1) {
    return undefined;
  }
  return lines[0]
    ?.slice(key.length + 1)
    .trim()
    .replace(/^"(?<value>.*)"$/u, '$<value>');
};

const decodeQuoted = Schema.decodeResult(Schema.fromJsonString(Schema.String));
export const matchesDatabase = (env: string, admin: URL, runtime: URL, database: string, user: string) => {
  const generated = (key: string): string | undefined => {
    const rows = env.split(/\r?\n/u).filter((line) => line.startsWith(`${key}=`));
    const raw = rows[0]?.slice(key.length + 1);
    if (rows.length !== 1 || raw === undefined || raw === '') {
      return undefined;
    }
    const value = raw.startsWith('"') ? Result.getOrThrow(decodeQuoted(raw)) : raw;
    return value.trim() !== '' && !/^(?:REDACTED|\*+)$/iu.test(value) ? value : undefined;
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
};

const portPlaceholder = `\${port}`;
const originFor = (name: string, env: string, recipes: typeof DeploymentRecipes.Type): string | undefined => {
  const template = variable(env, `${name}_zeropsSubdomainString`)?.replace(`\\${portPlaceholder}`, portPlaceholder);
  if (template !== `https://${name}-1e7a-${portPlaceholder}.prg1.zerops.app`) {
    return undefined;
  }
  const ports = recipes.zerops
    .find((recipe) => recipe.setup.replaceAll('-', '') === name)
    ?.run.ports.filter((port) => port.httpSupport);
  const port = ports?.[0]?.port;
  if (ports?.length !== 1 || port === undefined || port < 1 || port > 65_535) {
    return undefined;
  }
  return `${template.replace(portPlaceholder, String(port))}/`;
};

export interface GreenfieldTarget {
  readonly modules: readonly {
    readonly backend: { readonly baseUrl: string; readonly transport: string };
    readonly deployment: { readonly appId: string };
  }[];
}

const validService = (service: (typeof Services.Type)['list'][number], fresh: boolean) => {
  if (
    (privateServices.has(service.name) && service.subdomainAccess) ||
    service.userData.some(
      ({ key }) => key === SOURCE || key === READ_TOKEN || key === 'DATABASE_URL' || key === 'DATABASE_ADMIN_URL',
    )
  ) {
    return false;
  }
  if (service.name === 'db18') {
    return service.status === 'ACTIVE';
  }
  if (service.status === 'READY_TO_DEPLOY') {
    return service.activeAppVersion === undefined || service.activeAppVersion === null;
  }
  return !fresh && service.status === (service.name === 'migrator' ? 'STOPPED' : 'ACTIVE');
};

const matchesTarget = (
  target: GreenfieldTarget,
  origins: ReadonlyMap<string, string>,
  inventory: typeof Services.Type,
) => {
  const running = new Set(['db18', 'spicedb', 'outboxworkerhost', 'shellsuperapp']);
  for (const { backend, deployment } of target.modules) {
    const name = deployment.appId.replaceAll('-', '');
    if (running.has(name) || backend.transport !== 'node-http' || origins.get(name) !== backend.baseUrl) {
      return false;
    }
    running.add(name);
  }
  return inventory.list.every(({ name, status }) => {
    if (name === 'migrator') {
      return status === 'STOPPED';
    }
    return status === (running.has(name) ? 'ACTIVE' : 'READY_TO_DEPLOY');
  });
};

interface ServiceBinding {
  id: string;
  name: string;
  origin: string | undefined;
}

const matchesMembership = (
  names: readonly string[],
  inventory: typeof Services.Type,
  registered: ReadonlyMap<string, (typeof Services.Type)['list'][number]>,
) => {
  const { list, total } = inventory;
  return (
    total === list.length &&
    total === names.length &&
    registered.size === total &&
    new Set(names).size === total &&
    new Set(list.map(({ id }) => id)).size === total &&
    names.includes('shellsuperapp') &&
    [...privateServices].every((name) => registered.has(name))
  );
};

/** Host-mode placement is not release selection. Pin every service ID, including dormant slots. */
export const inspectInventory = (input: {
  readonly env: string;
  readonly fresh: boolean;
  readonly inventory: typeof Services.Type;
  readonly migrator?: { readonly projectId: string; readonly serviceId: string };
  readonly recipes: typeof DeploymentRecipes.Type;
  readonly source: string;
  readonly target?: GreenfieldTarget;
}): ServiceBinding[] | undefined => {
  const { env, fresh, inventory, migrator, recipes, source, target } = input;
  const names = EffectArray.sort(
    [
      'db18',
      ...recipes.zerops.flatMap(({ setup }) =>
        setup === 'cloudflared' || setup.endsWith('-worker') ? [] : [setup.replaceAll('-', '')],
      ),
    ],
    Order.String,
  );
  const byName = new Map(inventory.list.map((service) => [service.name, service]));
  if (
    !matchesMembership(names, inventory, byName) ||
    variable(env, SOURCE) !== source ||
    (variable(env, READ_TOKEN) ?? '') === '' ||
    (migrator && (migrator.projectId !== MAIN_PROJECT || byName.get('migrator')?.id !== migrator.serviceId))
  ) {
    return undefined;
  }
  const origins = new Map<string, string>();
  const services = [];
  for (const name of names) {
    const service = byName.get(name);
    if (!service || !validService(service, fresh)) {
      return undefined;
    }
    if (!privateServices.has(name)) {
      const origin = originFor(name, env, recipes);
      if (origin === undefined) {
        return undefined;
      }
      origins.set(name, origin);
    }
    services.push({ id: service.id, name, origin: origins.get(name) });
  }
  if (new Set(origins.values()).size !== origins.size || (target && !matchesTarget(target, origins, inventory))) {
    return undefined;
  }
  return services;
};

// The v1 digest binds this exact field order (including name before id) and a trailing newline.
const encodeProof = Schema.encodeResult(
  Schema.fromJsonString(Schema.Unknown, {
    replacer: [
      'version',
      'environment',
      'project',
      'database',
      'oid',
      'cluster',
      'user',
      'source',
      'services',
      'name',
      'id',
      'origin',
    ],
  }),
);

export const proofDocument = (
  identity: { readonly cluster: string; readonly database: string; readonly oid: string; readonly user: string },
  source: string,
  services: NonNullable<ReturnType<typeof inspectInventory>>,
) => {
  const { cluster, database, oid, user } = identity;
  const encoded = encodeProof({
    cluster,
    database,
    environment: 'production',
    oid,
    project: MAIN_PROJECT,
    services,
    source,
    user,
    version: 1,
  });
  const document = `${Result.getOrThrow(encoded)}\n`;
  return { digest: createHash('sha256').update(document).digest('hex'), document };
};
