import { Config, ConfigProvider, Context, Effect, Redacted } from 'effect';

export interface TelemetryConfig {
  readonly endpoint: string;
  readonly key?: Redacted.Redacted;
}

const loopback = new Set(['127.0.0.1', '[::1]', 'localhost']);
const baseUrl = /^https?:\/\/[a-zA-Z0-9.:[\]-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/u;
const bearer = /^[a-zA-Z0-9._~+/-]{1,1024}={0,2}$/u;

// A credential selects the managed gateway. A bare process speaks standard OTLP/HTTP locally.
// Never forward a credential to the fallback, even when a supplied override is malformed.
const localCollector: TelemetryConfig = { endpoint: 'http://127.0.0.1:4318' };
const mapleGateway = 'https://maple-2629-8080.prg1.zerops.app';

export const telemetryConfig: Effect.Effect<TelemetryConfig> = Effect.gen(function* readTelemetryConfig() {
  const key = yield* Config.Redacted('ONTOS_MAPLE_INGEST_KEY');
  if (!bearer.test(Redacted.value(key))) {
    return localCollector;
  }
  const endpoint = yield* Config.String('ONTOS_MAPLE_ENDPOINT').pipe(Config.withDefault(mapleGateway));
  const url = URL.parse(endpoint);
  if (
    url === null ||
    !baseUrl.test(endpoint) ||
    (url.protocol !== 'https:' &&
      (!loopback.has(url.hostname) || (yield* Config.String('OTEL_DEPLOYMENT_ENVIRONMENT')) !== 'test'))
  ) {
    return localCollector;
  }
  return { endpoint: url.href.replace(/\/$/u, ''), key };
}).pipe(
  // Only an absent override can select the managed gateway. Effect normally treats "" as absent.
  Effect.updateService(ConfigProvider.ConfigProvider, (provider) =>
    provider === Context.get(Context.empty(), ConfigProvider.ConfigProvider)
      ? ConfigProvider.fromEnv({ preserveEmptyStrings: true })
      : provider,
  ),
  Effect.orElseSucceed(() => localCollector),
);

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
