import { ConfigProvider, Layer, ManagedRuntime } from 'effect';
import { FetchHttpClient } from 'effect/http';

/** The demo's settings from the environment, and requests that follow no redirect. */
export const demoRuntime = ManagedRuntime.make(
  Layer.mergeAll(ConfigProvider.layer(ConfigProvider.fromEnv()), FetchHttpClient.layer).pipe(
    Layer.provideMerge(Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'manual' })),
  ),
);
