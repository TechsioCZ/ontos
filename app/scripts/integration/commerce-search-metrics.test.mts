import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { it } from 'effect-rstest';

import type { MetricScenario } from './support/commerce-search-discovery-metrics.mts';
import { runDiscoveryMetricHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryOwnerActionLayer } from './support/commerce-search-discovery-owner-facts.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

const run = (scenario: MetricScenario) =>
  Effect.scoped(runDiscoveryMetricHost(scenario)).pipe(
    Effect.provide(discoveryOwnerActionLayer),
    Effect.provide(services),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
  );

it.live(
  'E5/I4: signed Retail price, stock and private prices under both selection policies',
  () => run('prices'),
  600_000,
);

it.live(
  'E5/I4: signed Retail pricing and availability outages and recovery under both selection policies',
  () => run('outages'),
  600_000,
);
