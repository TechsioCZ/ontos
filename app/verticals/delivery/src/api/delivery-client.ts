import { makeEffectBffClientOptions } from '@app/shared-contracts/client-runtime';
import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { Context, Layer } from 'effect';
import type { HttpApi, HttpApiClient } from 'effect/http-api';

import { deliveryApiContract, deliveryApi, deliveryOperationContexts } from '../../shared/api.ts';

// <generated-action-http-client-exports>
export { executeConfigureMethod, executeConfigureMethodWithAuthorization } from './configure-method-action-client.ts';
export type { ConfigureMethodActionClientOptions } from './configure-method-action-client.ts';
export {
  executeConfigureProvider,
  executeConfigureProviderWithAuthorization,
} from './configure-provider-action-client.ts';
export type { ConfigureProviderActionClientOptions } from './configure-provider-action-client.ts';
// </generated-action-http-client-exports>

type DeliveryApiGroups = typeof deliveryApi extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;
/** Only the foundation group is reachable through this Service; the business groups have standalone clients. */
type FoundationClient = Pick<HttpApiClient.Client<DeliveryApiGroups>, 'foundation'>;
type ClientOptionsEffect = ReturnType<typeof makeEffectBffClientOptions>;
const foundationClient: Effect.Effect<FoundationClient, Effect.Error<ClientOptionsEffect>> = Effect.gen(
  function* acquireDeliveryFoundationClient() {
    const clientOptions = yield* makeEffectBffClientOptions({
      defaultApiPrefix: deliveryApiContract.apiPrefix,
      requestContext: { operationContext: deliveryOperationContexts.readiness },
    });
    return yield* makeEffectHttpApiClient(deliveryApi, clientOptions);
  },
);
/** Readiness transport is acquired once per composed Layer lifetime. */
export class DeliveryFoundationClient extends Context.Service<DeliveryFoundationClient, FoundationClient>()(
  '@app/delivery/api/delivery-client/DeliveryFoundationClient',
) {}
export const DeliveryFoundationClientLive = Layer.effect(DeliveryFoundationClient, foundationClient);
/** Business operations use their standalone assertion-bound generated clients. */
export const getDeliveryReadiness = DeliveryFoundationClient.pipe(
  Effect.flatMap((client) => client.foundation.readiness({})),
);
