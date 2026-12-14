import { createHash } from 'node:crypto';

import { Array as EffectArray, Order, Result, Schema } from 'effect';

// A single reviewed exception, not an operator-supplied list of "empty" projects.
export const MAIN_PROJECT = 'UaSxKjiwQJAAjdugIQq5ZQ';
export const SOURCE = 'ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL';
const READ_TOKEN = 'ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN';
export const MAIN_NAMESPACE = 'd17bf3a33cc44b6089c8010c53c40579';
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
const originTemplate = (name: string) => `https://${name}-1e7a-${portPlaceholder}.prg1.zerops.app`;
const originFor = (name: string, port: number) => `${originTemplate(name).replace(portPlaceholder, String(port))}/`;

const Binding = Schema.Struct({
  id: nativeId,
  name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]*$/u)),
  origin: Schema.optionalKey(Schema.NonEmptyString),
});
export type ServiceBinding = typeof Binding.Type;

const validOrigin = ({ name, origin }: ServiceBinding) => {
  if (privateServices.has(name)) {
    return origin === undefined;
  }
  const port = Number(origin?.match(/-(?<port>[1-9]\d{0,4})\.prg1\.zerops\.app\/$/u)?.groups?.['port']);
  return port <= 65_535 && origin === originFor(name, port);
};

const Placement = Schema.Array(Binding).check(
  Schema.makeFilter((services) => {
    const names = new Set(services.map(({ name }) => name));
    return (
      names.has('shellsuperapp') &&
      [...privateServices].every((name) => names.has(name)) &&
      new Set(services.map(({ id }) => id)).size === services.length &&
      services.every((service, index) => service.name > (services[index - 1]?.name ?? '') && validOrigin(service))
    );
  }),
);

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
  if (fresh) {
    return false;
  }
  if (service.status === 'STOPPED') {
    return service.name === 'migrator' || (!privateServices.has(service.name) && service.name !== 'shellsuperapp');
  }
  return service.name !== 'migrator' && service.status === 'ACTIVE';
};

const matchesTarget = (
  target: GreenfieldTarget,
  registered: ReadonlyMap<string, ServiceBinding>,
  inventory: typeof Services.Type,
) => {
  const running = new Set(['db18', 'spicedb', 'outboxworkerhost', 'shellsuperapp']);
  for (const { backend, deployment } of target.modules) {
    const name = deployment.appId.replaceAll('-', '');
    if (running.has(name) || backend.transport !== 'node-http' || registered.get(name)?.origin !== backend.baseUrl) {
      return false;
    }
    running.add(name);
  }
  return inventory.list.every(({ name, status }) => {
    if (name === 'migrator') {
      return status === 'STOPPED';
    }
    return running.has(name) ? status === 'ACTIVE' : status === 'READY_TO_DEPLOY' || status === 'STOPPED';
  });
};

interface Fleet {
  readonly env: string;
  readonly inventory: typeof Services.Type;
  readonly migrator?: { readonly projectId: string; readonly serviceId: string };
  readonly source: string;
  readonly target?: GreenfieldTarget;
}

const matchesTemplate = (name: string, env: string) => {
  const template = variable(env, `${name}_zeropsSubdomainString`)?.replace(`\\${portPlaceholder}`, portPlaceholder);
  return template === originTemplate(name);
};

const inspectFleet = (
  { env, inventory, migrator, source, target }: Fleet,
  placement: readonly ServiceBinding[],
  fresh: boolean,
): readonly ServiceBinding[] | undefined => {
  const registered = new Map(placement.map((service) => [service.name, service]));
  const { list, total } = inventory;
  if (
    !Schema.is(Placement)(placement) ||
    total !== list.length ||
    total !== placement.length ||
    new Set(list.map(({ name }) => name)).size !== total ||
    variable(env, SOURCE) !== source ||
    (variable(env, READ_TOKEN) ?? '') === '' ||
    (migrator && (migrator.projectId !== MAIN_PROJECT || registered.get('migrator')?.id !== migrator.serviceId))
  ) {
    return undefined;
  }
  for (const service of list) {
    const { name } = service;
    if (registered.get(name)?.id !== service.id || !validService(service, fresh)) {
      return undefined;
    }
    if (!privateServices.has(name) && !matchesTemplate(name, env)) {
      return undefined;
    }
  }
  return target && !matchesTarget(target, registered, inventory) ? undefined : placement;
};

/** Host-mode placement is not release selection. Pin every service ID, including dormant slots. */
export const inspectInventory = (
  input: Fleet & {
    readonly fresh: boolean;
    readonly recipes: typeof DeploymentRecipes.Type;
  },
): readonly ServiceBinding[] | undefined => {
  const ids = new Map(input.inventory.list.map(({ id, name }) => [name, id]));
  const database = ids.get('db18');
  if (database === undefined) {
    return undefined;
  }
  const services: ServiceBinding[] = [{ id: database, name: 'db18' }];
  for (const { run, setup } of input.recipes.zerops) {
    if (setup === 'cloudflared' || setup.endsWith('-worker')) {
      continue;
    }
    const name = setup.replaceAll('-', '');
    const id = ids.get(name);
    if (id === undefined) {
      return undefined;
    }
    if (privateServices.has(name)) {
      services.push({ id, name });
    } else {
      const ports = run.ports.filter(({ httpSupport }) => httpSupport);
      const port = ports[0]?.port;
      if (ports.length !== 1 || port === undefined) {
        return undefined;
      }
      services.push({ id, name, origin: originFor(name, port) });
    }
  }
  return inspectFleet(
    input,
    EffectArray.sort(
      services,
      Order.mapInput(Order.String, (s: ServiceBinding) => s.name),
    ),
    input.fresh,
  );
};

/** Renewal observes the native fleet against the stored placement, never checkout recipes. */
export const inspectEnrolledInventory = (input: Fleet & { readonly placement: readonly ServiceBinding[] }) =>
  inspectFleet(input, input.placement, false);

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
  services: readonly ServiceBinding[],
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

const decodeProof = Schema.decodeResult(
  Schema.fromJsonString(
    Schema.Struct({
      cluster: Schema.String.check(Schema.isPattern(/^\d+$/u)),
      database: Schema.NonEmptyString,
      environment: Schema.Literal('production'),
      oid: Schema.String.check(Schema.isPattern(/^\d+$/u)),
      project: Schema.Literal(MAIN_PROJECT),
      services: Placement,
      source: Schema.NonEmptyString,
      user: Schema.NonEmptyString,
      version: Schema.Literal(1),
    }),
  ),
);

/** Decode only canonical proof bytes. The caller binds them to the live database, source and stored digest. */
export const decodeEnrolledPlacement = (document: string): readonly ServiceBinding[] | undefined => {
  const proof = Result.getOrUndefined(decodeProof(document));
  if (!proof || proofDocument(proof, proof.source, proof.services).document !== document) {
    return undefined;
  }
  return proof.services;
};
