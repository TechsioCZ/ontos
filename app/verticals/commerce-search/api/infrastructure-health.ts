import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceSearchApi, commerceSearchFoundationApi } from '../shared/api.ts';
import { CommerceSearchInfrastructureHealthSchema } from '../shared/infrastructure-health.ts';
import { ultramodernApiMarker } from '../shared/ultramodern-build.ts';
import { commerceSearchManifest } from '../vertical.manifest.ts';

const infrastructureHealth = CommerceSearchInfrastructureHealthSchema.make({
  activationDefault: commerceSearchManifest.activation.defaultState,
  marker: ultramodernApiMarker,
  moduleId: commerceSearchManifest.module.id,
  searchPublished: true,
  status: 'full_search_unavailable',
});

const readiness = () => Effect.succeed(infrastructureHealth);

export const commerceSearchReadinessLive = HttpApiBuilder.group(commerceSearchApi, 'foundation', (handlers) =>
  handlers.handle('readiness', readiness),
);

export const commerceSearchInfrastructureReadinessLive = HttpApiBuilder.group(
  commerceSearchFoundationApi,
  'foundation',
  (handlers) => handlers.handle('readiness', readiness),
);
