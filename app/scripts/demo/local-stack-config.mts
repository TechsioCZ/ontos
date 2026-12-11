import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parseEnv } from 'node:util';

import { Config, Effect, FileSystem, Option, Schema } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

export class StackStartupError extends Schema.TaggedError<StackStartupError>()('StackStartupError', {
  message: Schema.String,
}) {}

const HttpPort = Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 1 }));
const port = (key: string, value: number) => Config.schema(HttpPort, key).pipe(Config.withDefault(value));
export const N1StorefrontEnvPath = Config.String('N1_LOCAL_STOREFRONT_ENV_PATH').pipe(
  Config.withDefault('.scratch/n1-local/storefront.env'),
);

const n1Owners = [
  'party-registry',
  'merchandise',
  'commerce-customer-context',
  'commerce-market-catalog',
  'commerce-storefront-api',
  'storefront-registry',
  'work-tasks',
  'privacy',
  'tax',
  'workforce',
  'tagging',
  'finance-billing',
] as const;

export const StackOptions = Config.schema(Schema.Literals(['sales', 'n1']), 'DEMO_PROFILE').pipe(
  Config.withDefault('sales'),
  Config.flatMap((profile) =>
    Config.all({
      buildJobs: Config.schema(Schema.Int.check(Schema.isGreaterThan(0)), 'DEMO_BUILD_JOBS').pipe(
        Config.withDefault(1),
      ),
      compositionPort: port('DEMO_COMPOSITION_PORT', 3041),
      dispatcherPort: port('EMAIL_DISPATCHER_PORT', 3096),
      n1BackendEnvPath: Config.String('N1_LOCAL_BACKEND_ENV_PATH').pipe(
        Config.withDefault('.scratch/n1-local/backend.env'),
      ),
      n1StorefrontEnvPath: N1StorefrontEnvPath,
      profile: Config.succeed(profile),
      rebuild: Config.String('DEMO_REBUILD').pipe(
        Config.withDefault('0'),
        Config.map((value) => value === '1'),
      ),
      reset: (profile === 'n1' ? Config.schema(Schema.Literal('0'), 'DEMO_RESET') : Config.String('DEMO_RESET')).pipe(
        Config.withDefault(profile === 'n1' ? '0' : '1'),
        Config.map((value) => value !== '0'),
      ),
      reuseBuilds: Config.String('DEMO_SKIP_BUILD').pipe(
        Config.withDefault('0'),
        Config.map((value) => value === '1'),
      ),
      verticals: Config.option(Config.String('DEMO_VERTICALS')).pipe(
        Config.map((value) =>
          value.pipe(
            Option.map((ids) => [
              ...new Set(
                ids
                  .trim()
                  .split(/[\s,]+/u)
                  .filter(Boolean),
              ),
            ]),
            Option.match({
              onNone: () => (profile === 'n1' ? [...n1Owners] : undefined),
              onSome: (selected) => (profile === 'n1' ? [...new Set([...n1Owners, ...selected])] : selected),
            }),
          ),
        ),
      ),
    }),
  ),
);

const Topology = Schema.fromJsonString(
  Schema.Struct({
    verticals: Schema.Array(
      Schema.Struct({
        backendFederation: Schema.optional(
          Schema.Struct({
            executionSurfaces: Schema.Struct({ node: Schema.optional(Schema.Struct({ manifestUrl: Schema.String })) }),
          }),
        ),
        id: Schema.String,
      }),
    ),
  }),
);

export const ownerPlans = Effect.fn('Demo.ownerPlans')(function* ownerPlans(
  app: string,
  verticals?: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const topology = yield* fs
    .readFileString(path.join(app, 'topology/reference-topology.json'))
    .pipe(Effect.flatMap(Schema.decodeEffect(Topology)));
  const shell = {
    directory: 'apps/shell-super-app',
    id: 'shell-super-app',
    manifest: '/.well-known/ontos-shell-runtime.json',
    port: 3020,
  };
  const selected = verticals ?? topology.verticals.map(({ id }) => id);
  // The first topology entry of an id wins, as a lookup by id would find it.
  const verticalsById = new Map(topology.verticals.toReversed().map((vertical) => [vertical.id, vertical]));
  const modules = [];
  for (const id of selected) {
    const manifestUrl = verticalsById.get(id)?.backendFederation?.executionSurfaces.node?.manifestUrl;
    if (manifestUrl === undefined) {
      return yield* new StackStartupError({ message: `Unknown Node owner in DEMO_VERTICALS: ${id}` });
    }
    modules.push({
      directory: `verticals/${id}`,
      id,
      manifest: '/.well-known/ontos-module-manifest.json',
      port: Number(new URL(manifestUrl).port),
    });
  }
  return { all: [shell, ...modules], modules, shell };
});

export type OwnerPlan = Effect.Success<ReturnType<typeof ownerPlans>>['all'][number];

export const COMPOSE_ARGS = ['compose', '-f', 'docker-compose.yml', '-f', 'scripts/demo/compose.demo.yml'];

export const ensureDemoEnv = Effect.fn('Demo.ensureDemoEnv')(function* ensureDemoEnv(app: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = path.join(app, '.env');
  if (yield* fs.exists(file)) {
    return;
  }
  const example = yield* fs.readFileString(path.join(app, '.env.example'));
  const content = example
    .replace(/^BETTER_AUTH_SECRET=.*$/mu, `BETTER_AUTH_SECRET=${randomBytes(24).toString('hex')}`)
    .replace(/^POSTGRES_DB=.*$/mu, 'POSTGRES_DB=siampark_demo')
    .replaceAll(/@localhost:5433\/ontos$/gmu, '@localhost:5433/siampark_demo')
    .replace(/^COMMERCE_PORTAL_AUTH_URL=.*$/mu, 'COMMERCE_PORTAL_AUTH_URL=http://localhost:3070')
    .replace(/^COMMERCE_PORTAL_AUTH_SECRET=.*$/mu, `COMMERCE_PORTAL_AUTH_SECRET=${randomBytes(32).toString('hex')}`)
    .replace(
      /^COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS=.*$/mu,
      'COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS=http://localhost:3020,http://127.0.0.1:3070',
    )
    .replaceAll(/^COMMERCE_CORE_IDENTITY_.*\n/gmu, '');
  yield* fs.writeFileString(file, content, { flag: 'wx', mode: 0o600 });
});

export const readDemoEnv = Effect.fn('Demo.readDemoEnv')(function* readDemoEnv(app: string, file?: string) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(path.resolve(app, file ?? '.env'));
  return parseEnv(contents);
});

const configuredText = Schema.Trim.check(Schema.isMinLength(1));
const sourceRevision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));

/** Frontend observability needs the actual checkout SHA, independently of demo backend build identities. */
export const readN1SourceRevision = Effect.fn('Demo.readN1SourceRevision')(function* readN1SourceRevision(app: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(
      ChildProcess.make('git', ['rev-parse', 'HEAD'], {
        cwd: app,
        env: { GIT_CEILING_DIRECTORIES: '' },
        extendEnv: true,
        stderr: 'pipe',
      }),
    )
    .pipe(
      Effect.map((revision) => revision.trim()),
      Effect.flatMap(Schema.decodeUnknownEffect(sourceRevision)),
      Effect.mapError(() => new StackStartupError({ message: 'N1 frontend requires a real Git HEAD revision' })),
    );
});

const n1BackendEnvironment = Schema.Struct({
  COMMERCE_CORE_IDENTITY_BASE_URL: configuredText,
  COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS: configuredText,
  COMMERCE_PORTAL_AUTH_URL: configuredText,
  COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS: configuredText,
  COMMERCE_TENANT_CREDENTIALS: configuredText,
  N1_LOCAL_OWNER_PRINCIPAL_ID: Schema.String.check(Schema.isUUID()),
  ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT: configuredText,
  ONTOS_STOREFRONT_ROUTE_LIMITS: Schema.optionalKey(configuredText),
});
const n1StorefrontTargetEnvironment = Schema.Struct({
  ONTOS_SHELL_URL: configuredText,
  ONTOS_STOREFRONT_LEGAL_ENTITY_ID: Schema.String.check(Schema.isUUID()),
  ONTOS_STOREFRONT_TENANT_ID: Schema.String.check(Schema.isUUID()),
});
const n1StorefrontEnvironment = Schema.Struct({
  ...n1StorefrontTargetEnvironment.fields,
  ONTOS_STOREFRONT_CLIENT_ID: Schema.String.check(Schema.isUUID()),
  ONTOS_STOREFRONT_CLIENT_SECRET: configuredText,
  STOREFRONT_IMAGE_HOSTS: Schema.optionalKey(configuredText),
});

const requireLocalShell = Effect.fn('Demo.requireLocalShell')(function* requireLocalShell(address: string) {
  const url = yield* Effect.try({
    catch: () => new StackStartupError({ message: 'N1 local profile requires the local Shell on port 3020' }),
    try: () => new URL(address),
  });
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.port !== '3020' ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    return yield* new StackStartupError({ message: 'N1 local profile requires the local Shell on port 3020' });
  }
  return yield* Effect.void;
});

export const readN1StorefrontEnvironment = Effect.fn('Demo.readN1StorefrontEnvironment')(
  function* readN1StorefrontEnvironment(app: string, file: string) {
    const storefront = yield* readDemoEnv(app, file).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(n1StorefrontEnvironment)),
      Effect.mapError(
        () =>
          new StackStartupError({
            message: 'N1 storefront environment is missing or invalid; see scripts/demo/README.md',
          }),
      ),
    );
    yield* requireLocalShell(storefront.ONTOS_SHELL_URL);
    return storefront;
  },
);

/** Local operator configuration only; never include secret-bearing decoder input in an error. */
export const readN1LocalEnvironment = Effect.fn('Demo.readN1LocalEnvironment')(function* readN1LocalEnvironment(
  app: string,
  options: { readonly n1BackendEnvPath: string; readonly n1StorefrontEnvPath: string },
) {
  const backend = yield* readDemoEnv(app, options.n1BackendEnvPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(n1BackendEnvironment)),
    Effect.mapError(
      () =>
        new StackStartupError({ message: 'N1 backend environment is missing or invalid; see scripts/demo/README.md' }),
    ),
  );
  const storefront = yield* readDemoEnv(app, options.n1StorefrontEnvPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(n1StorefrontTargetEnvironment)),
    Effect.mapError(
      () =>
        new StackStartupError({ message: 'N1 storefront target is missing or invalid; see scripts/demo/README.md' }),
    ),
  );
  yield* requireLocalShell(backend.COMMERCE_CORE_IDENTITY_BASE_URL);
  yield* requireLocalShell(storefront.ONTOS_SHELL_URL);
  return { backend, storefront };
});
