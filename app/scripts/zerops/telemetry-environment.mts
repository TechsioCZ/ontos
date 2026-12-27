import { Config, Effect, Option, Record as EffectRecord, Redacted } from 'effect';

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

export const backendTelemetryEnvironment = Effect.gen(function* readBackendTelemetryEnvironment() {
  const values = yield* TelemetryEnvironment;
  const endpoint = Option.getOrUndefined(values.ONTOS_MAPLE_ENDPOINT);
  const key = Option.getOrUndefined(values.ONTOS_MAPLE_INGEST_KEY);
  if (
    endpoint === undefined ||
    Redacted.value(endpoint).trim().length === 0 ||
    key === undefined ||
    Redacted.value(key).trim().length === 0
  ) {
    return withoutTelemetryEnvironment;
  }
  return {
    ONTOS_MAPLE_ENDPOINT: endpoint,
    ONTOS_MAPLE_INGEST_KEY: key,
    OTEL_DEPLOYMENT_ENVIRONMENT: Option.getOrUndefined(values.OTEL_DEPLOYMENT_ENVIRONMENT),
    OTEL_SERVICE_VERSION: Option.getOrUndefined(values.OTEL_SERVICE_VERSION),
  };
}).pipe(Effect.orElseSucceed(() => withoutTelemetryEnvironment));
