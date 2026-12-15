import { defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer } from 'effect';

import type { PartyRegistryDeployment } from '../../../verticals/commerce-customer-context/tests/support/invitation-owner-deployment.ts';
import partyRegistryApi from '../../../verticals/party-registry/api/index.ts';

export const invitationPartyRegistry: PartyRegistryDeployment = (configuration) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      defineEffectBff({
        ...partyRegistryApi,
        layer: partyRegistryApi.layer.pipe(Layer.provide(configuration)),
      }).createHandler(),
    ),
    (api) => Effect.promise(async () => await api.dispose()),
  ).pipe(Effect.map((api) => (request: Request) => Effect.promise(async () => await api.handler(request))));
