import { Effect } from 'effect';

import { Reactivity } from 'effect/reactivity';
import { it } from 'effect-rstest';

import type { MetricScenario } from './support/commerce-search-discovery-metrics.mts';
import { runDiscoveryMetricHost } from './support/commerce-search-discovery-host.spec.mts';
import { discoveryServices } from './support/commerce-search-discovery-services.mts';

const run = (scenario: MetricScenario) =>
  Effect.scoped(runDiscoveryMetricHost(scenario)).pipe(
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
  );

it.layer(discoveryServices, { excludeTestServices: true })((suite) => {
  suite.effect(
    'E5/I4: signed Retail price, stock and private prices under both selection policies',
    () => run('prices'),
    600_000,
  );

  suite.effect(
    'E5/I4: signed Retail pricing and availability outages and recovery under both selection policies',
    () => run('outages'),
    600_000,
  );
});
