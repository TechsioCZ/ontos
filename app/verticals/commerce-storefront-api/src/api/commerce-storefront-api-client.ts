// Generated from the pinned UltraModern API client; adapted to foundation-only Layer composition.
import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { Context, Layer } from 'effect';
import {
  commerceStorefrontApiApiContract,
  commerceStorefrontApiFoundationApi,
  commerceStorefrontApiOperationContexts,
} from '../../shared/api.ts';

// Readiness is the only operation it calls, so the client is built from the foundation group alone.
const foundationClient = makeEffectHttpApiClient(commerceStorefrontApiFoundationApi, {
  baseUrl: commerceStorefrontApiApiContract.apiPrefix,
  requestContext: { operationContext: commerceStorefrontApiOperationContexts.readiness },
});
type FoundationClient = Effect.Success<typeof foundationClient>;
/** Foundation transport is acquired once per composed Layer lifetime. */
export class CommerceStorefrontApiFoundationClient extends Context.Service<
  CommerceStorefrontApiFoundationClient,
  FoundationClient
>()('@app/commerce-storefront-api/api/commerce-storefront-api-client/CommerceStorefrontApiFoundationClient') {}
export const CommerceStorefrontApiFoundationClientLive = Layer.effect(
  CommerceStorefrontApiFoundationClient,
  foundationClient,
);
/** This aggregate exposes readiness only; the storefront routes are consumed by external storefront backends. */
export const getCommerceStorefrontApiReadiness = CommerceStorefrontApiFoundationClient.pipe(
  Effect.flatMap((client) => client.foundation.readiness({})),
);
