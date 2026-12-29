import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

/** Platform services may outlive one test. Database subscriptions must not. */
export const nativeHttpPlatform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

/** For a single native scenario with its own PostgreSQL clients. */
export const nativeHttpScenario = Layer.merge(nativeHttpPlatform, Reactivity.layer);
