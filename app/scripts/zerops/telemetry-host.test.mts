import { ConfigProvider, Effect, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { backendTelemetryEnvironment, withoutTelemetryEnvironment } from './telemetry-environment.mts';

it.live('requires both host telemetry settings before passing either to a backend child', () =>
  Effect.gen(function* verifyEnvironment() {
    const endpoint = 'https://example.invalid';
    const incomplete = yield* backendTelemetryEnvironment.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ONTOS_MAPLE_ENDPOINT: endpoint }))),
    );
    expect(incomplete).toEqual(withoutTelemetryEnvironment);
    const complete = yield* backendTelemetryEnvironment.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ ONTOS_MAPLE_ENDPOINT: endpoint, ONTOS_MAPLE_INGEST_KEY: 'synthetic' }),
        ),
      ),
    );
    expect(complete.ONTOS_MAPLE_ENDPOINT).toEqual(Redacted.make(endpoint));
    expect(complete.ONTOS_MAPLE_INGEST_KEY).toEqual(Redacted.make('synthetic'));
  }),
);
