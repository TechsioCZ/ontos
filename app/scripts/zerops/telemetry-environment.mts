import { Config, ConfigProvider, Context, Effect, Option, Record as EffectRecord, Redacted } from 'effect';

const telemetryEnvironmentKeys = [
  'ONTOS_MAPLE_ENDPOINT',
  'ONTOS_MAPLE_INGEST_KEY',
  'OTEL_DEPLOYMENT_ENVIRONMENT',
  'OTEL_SERVICE_VERSION',
] as const;

/** Undefined removes a value from the inherited environment in Effect's Node spawner. */
export const withoutTelemetryEnvironment = EffectRecord.fromIterableWith(telemetryEnvironmentKeys, (key) => [
  key,
  undefined,
]);

const TelemetryEnvironment = Config.all({
  ONTOS_MAPLE_ENDPOINT: Config.option(Config.Redacted('ONTOS_MAPLE_ENDPOINT')),
  ONTOS_MAPLE_INGEST_KEY: Config.option(Config.Redacted('ONTOS_MAPLE_INGEST_KEY')),
  OTEL_DEPLOYMENT_ENVIRONMENT: Config.option(Config.String('OTEL_DEPLOYMENT_ENVIRONMENT')),
  OTEL_SERVICE_VERSION: Config.option(Config.String('OTEL_SERVICE_VERSION')),
});

const nonBlank = (value: Option.Option<Redacted.Redacted>) =>
  value.pipe(
    Option.filter((entry) => Redacted.value(entry).trim().length > 0),
    Option.getOrUndefined,
  );

export const backendTelemetryEnvironment = Effect.gen(function* readBackendTelemetryEnvironment() {
  const values = yield* TelemetryEnvironment;
  const key = nonBlank(values.ONTOS_MAPLE_INGEST_KEY);
  return {
    ONTOS_MAPLE_ENDPOINT: key === undefined ? undefined : Option.getOrUndefined(values.ONTOS_MAPLE_ENDPOINT),
    ONTOS_MAPLE_INGEST_KEY: key,
    OTEL_DEPLOYMENT_ENVIRONMENT: Option.getOrUndefined(values.OTEL_DEPLOYMENT_ENVIRONMENT),
    OTEL_SERVICE_VERSION: Option.getOrUndefined(values.OTEL_SERVICE_VERSION),
  };
}).pipe(
  // Only an absent override can select the managed gateway. Effect normally treats "" as absent.
  Effect.updateService(ConfigProvider.ConfigProvider, (provider) =>
    provider === Context.get(Context.empty(), ConfigProvider.ConfigProvider)
      ? ConfigProvider.fromEnv({ preserveEmptyStrings: true })
      : provider,
  ),
  Effect.orElseSucceed(() => withoutTelemetryEnvironment),
);
