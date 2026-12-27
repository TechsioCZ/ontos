import { ConfigProvider, Effect, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { backendTelemetryEnvironment, withoutTelemetryEnvironment } from './telemetry-environment.mts';

const environmentFor = (values: Record<string, string>) =>
  backendTelemetryEnvironment.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(values, { preserveEmptyStrings: true }),
    ),
  );

it.live('passes the project key alone so backends can use the built-in Maple destination', () =>
  Effect.gen(function* verifyProjectKey() {
    const keyOnly = yield* environmentFor({ ONTOS_MAPLE_INGEST_KEY: 'synthetic' });
    expect(keyOnly.ONTOS_MAPLE_ENDPOINT).toBeUndefined();
    expect(keyOnly.ONTOS_MAPLE_INGEST_KEY).toEqual(Redacted.make('synthetic'));
    expect(JSON.stringify(keyOnly)).not.toContain('synthetic');
  }),
);

it.live('preserves independent resource metadata and lets the backend handle zero settings', () =>
  Effect.gen(function* verifyDefaults() {
    expect(yield* environmentFor({})).toStrictEqual(withoutTelemetryEnvironment);
    const metadata = { OTEL_DEPLOYMENT_ENVIRONMENT: 'local', OTEL_SERVICE_VERSION: 'abcdef1' };
    expect(yield* environmentFor(metadata)).toStrictEqual({ ...withoutTelemetryEnvironment, ...metadata });
  }),
);

it.live('only passes endpoint overrides alongside a project key', () =>
  Effect.gen(function* verifyOverride() {
    const override = { ONTOS_MAPLE_ENDPOINT: 'https://example.invalid' };
    expect(yield* environmentFor(override)).toStrictEqual(withoutTelemetryEnvironment);
    expect(yield* environmentFor({ ...override, ONTOS_MAPLE_INGEST_KEY: '   ' })).toStrictEqual(
      withoutTelemetryEnvironment,
    );
    const complete = yield* environmentFor({ ...override, ONTOS_MAPLE_INGEST_KEY: 'synthetic' });
    expect(complete.ONTOS_MAPLE_ENDPOINT).toEqual(Redacted.make(override.ONTOS_MAPLE_ENDPOINT));
    expect(complete.ONTOS_MAPLE_INGEST_KEY).toEqual(Redacted.make('synthetic'));
  }),
);

it.live('preserves explicit blank endpoint overrides for the runtime to reject', () =>
  Effect.gen(function* blankOverride() {
    for (const endpoint of ['', '   ']) {
      const environment = yield* environmentFor({
        ONTOS_MAPLE_ENDPOINT: endpoint,
        ONTOS_MAPLE_INGEST_KEY: 'synthetic',
      });
      expect(environment.ONTOS_MAPLE_ENDPOINT).toEqual(Redacted.make(endpoint));
    }
  }),
);
