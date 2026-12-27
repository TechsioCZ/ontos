import { Config, Effect, Option, Redacted } from 'effect';

export interface TelemetryConfig {
  readonly endpoint: string;
  readonly key: Redacted.Redacted;
}

const loopback = new Set(['127.0.0.1', '[::1]', 'localhost']);
const baseUrl = /^https?:\/\/[a-zA-Z0-9.:[\]-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/u;
const bearer = /^[a-zA-Z0-9._~+/-]{1,1024}={0,2}$/u;

export const telemetryConfig: Effect.Effect<Option.Option<TelemetryConfig>> = Effect.gen(
  function* readTelemetryConfig() {
    const endpoint = yield* Config.String('ONTOS_MAPLE_ENDPOINT');
    const key = yield* Config.Redacted('ONTOS_MAPLE_INGEST_KEY');
    const url = URL.parse(endpoint);
    if (
      url === null ||
      !baseUrl.test(endpoint) ||
      !bearer.test(Redacted.value(key)) ||
      (url.protocol !== 'https:' &&
        (!loopback.has(url.hostname) || (yield* Config.String('OTEL_DEPLOYMENT_ENVIRONMENT')) !== 'test'))
    ) {
      return Option.none();
    }
    return Option.some({ endpoint: url.href.replace(/\/$/u, ''), key });
  },
).pipe(Effect.option, Effect.map(Option.flatten));

const environments = new Set(['local', 'development', 'test', 'preview', 'stage', 'staging', 'production']);

export const telemetryResource = Effect.fnUntraced(function* readResource(serviceName: string) {
  const version = yield* Config.String('OTEL_SERVICE_VERSION').pipe(Config.withDefault(''));
  const environment = yield* Config.String('OTEL_DEPLOYMENT_ENVIRONMENT').pipe(Config.withDefault(''));
  return {
    attributes: environments.has(environment) ? { 'deployment.environment.name': environment } : {},
    serviceName,
    serviceVersion: /^[a-f0-9]{7,64}$/u.test(version) ? version : undefined,
  };
});
