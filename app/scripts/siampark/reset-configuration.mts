import { parseDatabaseConnectionPair, parseSpiceDbConfig, SHARED_RUNTIME_IDENTITY } from '@app/core-runtime';
import { Config, Effect, Redacted, Schema } from 'effect';

export class DemoResetConfigurationError extends Schema.TaggedError<DemoResetConfigurationError>()(
  'DemoResetConfigurationError',
  { reason: Schema.String },
) {}

export const resetEnvironment = Config.all({
  BETTER_AUTH_SECRET: Config.Redacted('BETTER_AUTH_SECRET'),
  BETTER_AUTH_URL: Config.String('BETTER_AUTH_URL'),
  DATABASE_ADMIN_URL: Config.Redacted('DATABASE_ADMIN_URL'),
  DATABASE_URL: Config.Redacted('DATABASE_URL'),
  // The stage demo seed reaches stage's `db` through loopback forwarders and names it explicitly.
  ONTOS_DEMO_DATABASE_NAME: Config.String('ONTOS_DEMO_DATABASE_NAME').pipe(Config.withDefault('siampark_demo')),
  // Children that call the running Shell and composition must reach the same target as the reset itself.
  ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: Config.String('ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL').pipe(
    Config.withDefault('http://127.0.0.1:3041/active'),
  ),
  ONTOS_SHELL_URL: Config.String('ONTOS_SHELL_URL').pipe(Config.withDefault('http://localhost:3020')),
  SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
  SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
  SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
  ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT').pipe(
    Config.withDefault('development'),
  ),
});
export type DemoResetConfiguration = Effect.Success<ReturnType<typeof resetEnvironment.parse>>;
export type DemoResetChildEnvironment = { readonly [Key in keyof DemoResetConfiguration]: string };
const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const invalid = (reason: string) => new DemoResetConfigurationError({ reason });

export const validateResetEnvironment = Effect.fn('NajemparkDemo.validateLocalConfiguration')(
  function* validateLocalConfiguration(environment: DemoResetChildEnvironment) {
    yield* Schema.decodeUnknownEffect(Schema.Literal('development'))(
      environment.ULTRAMODERN_DEPLOYMENT_ENVIRONMENT,
    ).pipe(Effect.mapError(() => invalid('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT must be development')));
    yield* Schema.decodeEffect(Schema.Trim.check(Schema.isMinLength(32)))(environment.BETTER_AUTH_SECRET).pipe(
      Effect.mapError(() => invalid('BETTER_AUTH_SECRET must be at least 32 characters')),
    );
    const pair = yield* parseDatabaseConnectionPair(
      { DATABASE_ADMIN_URL: environment.DATABASE_ADMIN_URL, DATABASE_URL: environment.DATABASE_URL },
      { rejectIdentityOverrides: true },
    ).pipe(Effect.mapError((failure) => invalid(failure.reason)));
    if (!loopbackHosts.has(pair.admin.host) || !loopbackHosts.has(pair.runtime.host)) {
      return yield* invalid('DATABASE_URL and DATABASE_ADMIN_URL must use loopback PostgreSQL endpoints');
    }
    if (pair.runtime.user !== SHARED_RUNTIME_IDENTITY.role) {
      return yield* invalid(`DATABASE_URL must connect as ${SHARED_RUNTIME_IDENTITY.role}`);
    }
    if (
      pair.admin.database !== environment.ONTOS_DEMO_DATABASE_NAME ||
      pair.runtime.database !== environment.ONTOS_DEMO_DATABASE_NAME ||
      pair.admin.host !== pair.runtime.host ||
      pair.admin.port !== pair.runtime.port
    ) {
      return yield* invalid(
        'DATABASE_URL and DATABASE_ADMIN_URL must target the same host, port and demo database (ONTOS_DEMO_DATABASE_NAME, default siampark_demo)',
      );
    }
    yield* Schema.decodeEffect(Schema.Trim.check(Schema.isNonEmpty()))(environment.SPICEDB_CA_CERT).pipe(
      Effect.mapError(() => invalid('SPICEDB_CA_CERT is required; run pnpm env:local:ensure')),
    );
    const spice = yield* parseSpiceDbConfig(environment).pipe(Effect.mapError((failure) => invalid(failure.reason)));
    const endpoint = URL.parse(`http://${spice.endpoint}`);
    if (endpoint === null || !loopbackHosts.has(endpoint.hostname)) {
      return yield* invalid('SPICEDB_ENDPOINT must use a loopback host');
    }
    const auth = yield* Schema.decodeEffect(Schema.URLFromString)(environment.BETTER_AUTH_URL).pipe(
      Effect.mapError(() => invalid('BETTER_AUTH_URL must be an exact local HTTP origin')),
    );
    if (auth.protocol !== 'http:' || auth.origin !== environment.BETTER_AUTH_URL || !loopbackHosts.has(auth.hostname)) {
      return yield* invalid('BETTER_AUTH_URL must be an exact local HTTP origin');
    }
    return yield* Effect.void;
  },
);

/** Secrets are unwrapped only for validated native subprocess configuration. */
export const resetChildEnvironment = (configuration: DemoResetConfiguration): DemoResetChildEnvironment => ({
  ...configuration,
  BETTER_AUTH_SECRET: Redacted.value(configuration.BETTER_AUTH_SECRET),
  DATABASE_ADMIN_URL: Redacted.value(configuration.DATABASE_ADMIN_URL),
  DATABASE_URL: Redacted.value(configuration.DATABASE_URL),
  SPICEDB_PRESHARED_KEY: Redacted.value(configuration.SPICEDB_PRESHARED_KEY),
});
