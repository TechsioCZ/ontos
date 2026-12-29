import { databaseRuntime } from '#database-runtime';
import { Config, ConfigProvider, Context, Effect, Layer, Redacted, Schema } from 'effect';

import { loadDotEnvProvider } from '../environment/dotenv-provider.ts';
import { APP_ENV_PATH } from '../environment/workspace-environment.ts';
import { DatabaseConfigError } from './config-error.ts';
import { SHARED_RUNTIME_IDENTITY } from './database-identity-manifest.ts';
import type {
  DatabaseIdentity,
  DatabaseIdentityEnrollment,
  DatabaseIdentityId,
  DatabaseUrlKey,
} from './database-identity-manifest.ts';

export { DatabaseConfigError } from './config-error.ts';

export const ROOT_ENV_PATH = APP_ENV_PATH;

const requiredDatabaseUrlSchema = Schema.Trim.pipe(Schema.check(Schema.isMinLength(1)));
const invalidDatabaseUrlReason = (configKey: string): string =>
  `${configKey} must be a valid PostgreSQL connection URL`;
/** Connection parameters that would let a URL connect as a different user, server or database. */
const IDENTITY_OVERRIDE_PARAMETERS: ReadonlySet<string> = new Set([
  'db',
  'database',
  'dbname',
  'host',
  'hostaddr',
  'port',
  'user',
]);

interface DatabaseConfigFields {
  readonly connectionString: Redacted.Redacted;
  readonly database: string;
  readonly host: string;
  readonly port: number;
  readonly user: string;
}

const makeDatabaseConfigValue = (fields: DatabaseConfigFields) =>
  Object.freeze({
    get connectionString(): string {
      return Redacted.value(fields.connectionString);
    },
    database: fields.database,
    expectedRole: fields.user,
    host: fields.host,
    port: fields.port,
    user: fields.user,
  });

export type DatabaseConfigValue = ReturnType<typeof makeDatabaseConfigValue>;

/** Runtime transport credentials carry an expected origin role, not inferred origin metadata. */
export type RuntimeDatabaseConfigValue = Pick<DatabaseConfigValue, 'connectionString' | 'expectedRole'>;

export interface DatabaseConnectionPair {
  readonly admin: DatabaseConfigValue;
  readonly runtime: DatabaseConfigValue;
}

export class DatabaseConfig extends Context.Service<DatabaseConfig, RuntimeDatabaseConfigValue>()(
  '@app/core-runtime/db/config/DatabaseConfig',
) {}

/** Raw injected configuration values; Config.schema owns decoding each enrolled URL. */
const DatabaseEnvironmentSchema = Schema.Record(Schema.String, Schema.OptionFromUndefinedOr(Schema.String));
export type DatabaseEnvironment = typeof DatabaseEnvironmentSchema.Encoded;

export interface LoadDatabaseConfigOptions {
  readonly environment?: DatabaseEnvironment;
  readonly envPath?: string;
  /** The runtime login to read; its URL must connect as the identity's role. */
  readonly identity: DatabaseIdentity;
}

export interface LoadDatabaseConnectionPairOptions {
  readonly environment?: DatabaseEnvironment;
  readonly envPath?: string;
  /** The runtime login to pair with the admin; defaults to the shared runtime identity. */
  readonly identity?: DatabaseIdentity;
}

/** The admin connection and one runtime connection per checked-in database identity. */
export interface DatabaseIdentityConnections {
  readonly admin: DatabaseConfigValue;
  readonly runtime: Readonly<Record<DatabaseIdentityId, DatabaseConfigValue>>;
}

export interface LoadDatabaseIdentityConnectionsOptions {
  readonly enrollment: DatabaseIdentityEnrollment;
  readonly environment?: DatabaseEnvironment;
  readonly envPath?: string;
}

const configFailure = (reason: string, cause?: unknown): DatabaseConfigError =>
  new DatabaseConfigError({ cause, reason });

interface ReadDatabaseUrlOptions {
  readonly configKey: DatabaseUrlKey;
  readonly provider: ConfigProvider.ConfigProvider;
  /**
   * Reads the URL's server and database exactly as the PostgreSQL driver connects to them: query parameters that
   * would override its user, server or database are rejected, and the host and the database name are percent-decoded
   * by the driver's rule, the database being the path after its one leading slash (`//ontos` names `/ontos`).
   */
  readonly rejectIdentityOverrides?: boolean;
}

const hasValidDatabaseFields = ({
  database,
  host,
  port,
  user,
}: Omit<DatabaseConfigFields, 'connectionString'>): boolean =>
  database.length > 0 &&
  host.length > 0 &&
  Number.isSafeInteger(port) &&
  port >= 1 &&
  port <= 65_535 &&
  user.length > 0;

const readDatabaseUrl = Effect.fn('Config.readDatabaseUrl')(function* readDatabaseUrlEffect(
  options: ReadDatabaseUrlOptions,
) {
  const connectionString = yield* Config.schema(Schema.Redacted(requiredDatabaseUrlSchema), options.configKey)
    .parse(options.provider)
    .pipe(Effect.mapError((error) => configFailure(`${options.configKey} is required`, error)));
  const invalidReason = invalidDatabaseUrlReason(options.configKey);
  const parsed = yield* connectionString.pipe(
    Redacted.value,
    Schema.decodeEffect(Schema.URLFromString),
    Effect.mapError((error) => configFailure(invalidReason, error)),
  );

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return yield* configFailure(invalidReason);
  }
  if (
    options.rejectIdentityOverrides === true &&
    [...parsed.searchParams.keys()].some((parameter) => IDENTITY_OVERRIDE_PARAMETERS.has(parameter.toLowerCase()))
  ) {
    return yield* configFailure(`${options.configKey} must not override its user, server or database with parameters`);
  }

  const driverExact = options.rejectIdentityOverrides === true;
  const decoded = yield* Effect.try({
    catch: (error) => configFailure(invalidReason, error),
    try: () => ({
      authorityUser: decodeURIComponent(parsed.username),
      // `@effect/sql-pg` strips one leading slash and decodes the rest; a bracketed IPv6 host is compared as written.
      database: decodeURIComponent(parsed.pathname.replace(driverExact ? /^\//u : /^\/+/u, '')),
      host: driverExact && !parsed.hostname.startsWith('[') ? decodeURIComponent(parsed.hostname) : parsed.hostname,
    }),
  });
  const { host } = decoded;
  const port = parsed.port.length > 0 ? Math.trunc(Number(parsed.port)) : 5432;
  const queryUser = parsed.searchParams.getAll('user').at(-1);
  const user = queryUser === undefined || queryUser.length === 0 ? decoded.authorityUser : queryUser;

  if (!hasValidDatabaseFields({ database: decoded.database, host, port, user })) {
    return yield* configFailure(invalidReason);
  }

  return makeDatabaseConfigValue({
    connectionString,
    database: decoded.database,
    host,
    port,
    user,
  });
});

const parseDatabaseConfigWith = (
  provider: ConfigProvider.ConfigProvider,
  identity: DatabaseIdentity,
  rejectIdentityOverrides = false,
) => readDatabaseUrl({ configKey: identity.urlKey, provider, rejectIdentityOverrides });

const readAdminDatabaseUrl = (provider: ConfigProvider.ConfigProvider, rejectIdentityOverrides = false) =>
  readDatabaseUrl({ configKey: 'DATABASE_ADMIN_URL', provider, rejectIdentityOverrides });

const parseDatabaseConnectionPairWith = Effect.fn('Config.readDatabaseConnectionPair')(
  function* readDatabaseConnectionPairEffect(
    provider: ConfigProvider.ConfigProvider,
    identity: DatabaseIdentity,
    rejectIdentityOverrides: boolean,
  ) {
    const [runtime, admin] = yield* Effect.all(
      [
        parseDatabaseConfigWith(provider, identity, rejectIdentityOverrides),
        readAdminDatabaseUrl(provider, rejectIdentityOverrides),
      ],
      { concurrency: 1 },
    );

    if (
      admin.connectionString === runtime.connectionString ||
      admin.user === runtime.user ||
      runtime.user === 'postgres'
    ) {
      return yield* configFailure('Administrative and runtime PostgreSQL identities must be distinct');
    }

    return Object.freeze({ admin, runtime });
  },
);

/** Whether two connections reach the same server, port and database, whatever login each signs in as. */
export const targetsSameDatabase = (left: DatabaseConfigValue, right: DatabaseConfigValue): boolean =>
  left.host === right.host && left.port === right.port && left.database === right.database;

const readIdentityConnection = Effect.fn('Config.readIdentityConnection')(function* readIdentityConnectionEffect(
  provider: ConfigProvider.ConfigProvider,
  admin: DatabaseConfigValue,
  identity: DatabaseIdentity,
) {
  const connection = yield* readDatabaseUrl({ configKey: identity.urlKey, provider, rejectIdentityOverrides: true });
  if (connection.user !== identity.role) {
    return yield* configFailure(`${identity.urlKey} must connect as the ${identity.role} role`);
  }
  if (!targetsSameDatabase(admin, connection)) {
    return yield* configFailure(`${identity.urlKey} must target the DATABASE_ADMIN_URL server and database`);
  }
  return connection;
});

const parseDatabaseIdentityConnectionsWith = Effect.fn('Config.readDatabaseIdentityConnections')(
  function* readDatabaseIdentityConnectionsEffect(
    provider: ConfigProvider.ConfigProvider,
    enrollment: DatabaseIdentityEnrollment,
  ) {
    const admin = yield* readAdminDatabaseUrl(provider, true);
    const entries = yield* Effect.forEach(
      enrollment.identities,
      (identity) =>
        readIdentityConnection(provider, admin, identity).pipe(
          Effect.map((connection) => [identity.id, connection] as const),
        ),
      { concurrency: 1 },
    );
    const runtime: Readonly<Record<DatabaseIdentityId, DatabaseConfigValue>> = Object.freeze(
      Object.fromEntries(entries),
    );
    const users = [admin.user, ...Object.values(runtime).map(({ user }) => user)];
    if (users.includes('postgres', 1) || new Set(users).size !== users.length) {
      return yield* configFailure('Administrative and runtime PostgreSQL identities must be distinct');
    }
    return Object.freeze({ admin, runtime });
  },
);

export const parseDatabaseConfig = (
  environment: DatabaseEnvironment,
): Effect.Effect<DatabaseConfigValue, DatabaseConfigError> =>
  parseDatabaseConfigWith(
    ConfigProvider.fromUnknown(environment, { preserveEmptyStrings: true }),
    SHARED_RUNTIME_IDENTITY,
  );

/**
 * The administrative and shared runtime connections of one environment. With `rejectIdentityOverrides`, both URLs are
 * read exactly as the driver connects with them (`ReadDatabaseUrlOptions`), so `targetsSameDatabase` compares what the
 * two pools really reach.
 */
export const parseDatabaseConnectionPair = (
  environment: DatabaseEnvironment,
  options: { readonly rejectIdentityOverrides?: boolean } = {},
): Effect.Effect<DatabaseConnectionPair, DatabaseConfigError> =>
  parseDatabaseConnectionPairWith(
    ConfigProvider.fromUnknown(environment, { preserveEmptyStrings: true }),
    SHARED_RUNTIME_IDENTITY,
    options.rejectIdentityOverrides === true,
  );

const loadWithProvider = <Value>(
  parse: (provider: ConfigProvider.ConfigProvider) => Effect.Effect<Value, DatabaseConfigError>,
  options: Pick<LoadDatabaseIdentityConnectionsOptions, 'environment' | 'envPath'>,
): Effect.Effect<Value, DatabaseConfigError> => {
  const environmentProvider =
    options.environment === undefined
      ? ConfigProvider.fromEnv({ preserveEmptyStrings: true })
      : ConfigProvider.fromUnknown(options.environment, {
          preserveEmptyStrings: true,
        });
  const envPath = options.envPath ?? ROOT_ENV_PATH;

  return loadDotEnvProvider(envPath, configFailure).pipe(
    Effect.withSpan('Config.loadDotEnvProvider'),
    Effect.flatMap((fileProvider) => parse(ConfigProvider.orElse(environmentProvider, fileProvider))),
  );
};

const parseIdentityDatabaseConfigWith = Effect.fn('Config.readIdentityDatabaseConfig')(
  function* readIdentityDatabaseConfigEffect(provider: ConfigProvider.ConfigProvider, identity: DatabaseIdentity) {
    const connection = yield* parseDatabaseConfigWith(provider, identity);
    if (databaseRuntime.connectionIdentity === 'direct' && connection.user !== identity.role) {
      return yield* configFailure(`${identity.urlKey} must connect as the ${identity.role} role`);
    }
    return Object.freeze({
      get connectionString(): string {
        return connection.connectionString;
      },
      expectedRole: identity.role,
    });
  },
);

/**
 * Loads one runtime identity's connection, which must connect as that identity's role. A Worker takes
 * it from the identity's Hyperdrive binding.
 */
export const loadDatabaseConfig = (
  options: LoadDatabaseConfigOptions,
): Effect.Effect<RuntimeDatabaseConfigValue, DatabaseConfigError> =>
  loadWithProvider(
    (provider) =>
      databaseRuntime
        .runtimeDatabaseProvider(provider, options.identity)
        .pipe(Effect.flatMap((runtimeProvider) => parseIdentityDatabaseConfigWith(runtimeProvider, options.identity))),
    options,
  );

/** Selected migration and verification operations load only their administrative connection, not runtime credentials. */
export const loadAdministrativeDatabaseConnection = (
  options: Pick<LoadDatabaseIdentityConnectionsOptions, 'environment' | 'envPath'> = {},
): Effect.Effect<DatabaseConfigValue, DatabaseConfigError> =>
  loadWithProvider((provider) => readAdminDatabaseUrl(provider, true), options);

export const loadDatabaseConnectionPair = (
  options: LoadDatabaseConnectionPairOptions = {},
): Effect.Effect<DatabaseConnectionPair, DatabaseConfigError> => {
  const identity = options.identity ?? SHARED_RUNTIME_IDENTITY;
  return loadWithProvider((provider) => parseDatabaseConnectionPairWith(provider, identity, false), options);
};

/**
 * Loads the admin connection and every checked-in runtime identity. Each runtime URL must connect as
 * its identity's role, all users must differ, and every URL must target the admin's server and database
 * without parameters that override the user, server or database.
 */
export const loadDatabaseIdentityConnections = (
  options: LoadDatabaseIdentityConnectionsOptions,
): Effect.Effect<DatabaseIdentityConnections, DatabaseConfigError> =>
  loadWithProvider((provider) => parseDatabaseIdentityConnectionsWith(provider, options.enrollment), options);

export const makeDatabaseConfigLive = (identity: DatabaseIdentity): Layer.Layer<DatabaseConfig, DatabaseConfigError> =>
  Layer.effect(DatabaseConfig, loadDatabaseConfig({ identity }));

export const DatabaseConfigLive = makeDatabaseConfigLive(SHARED_RUNTIME_IDENTITY);
