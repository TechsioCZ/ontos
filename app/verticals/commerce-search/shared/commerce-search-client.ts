import { Context, Effect, Layer } from 'effect';
import { HttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import { commerceSearchApi } from './api.ts';

/** The native client exposes only foundation.readiness; no customer Search operation exists. */
export class CommerceSearchInfrastructureClient extends Context.Service<
  CommerceSearchInfrastructureClient,
  HttpApiClient.ForApi<typeof commerceSearchApi>
>()('@app/commerce-search/shared/commerce-search-client/CommerceSearchInfrastructureClient') {}

/**
 * Construct once per Layer lifetime from the caller's injected transport. The transport owns its
 * trusted BFF origin and API-prefix mapping; request data cannot select a destination.
 */
export const CommerceSearchInfrastructureClientLive = Layer.effect(
  CommerceSearchInfrastructureClient,
  Effect.gen(function* makeInfrastructureClient() {
    const httpClient = yield* HttpClient.HttpClient;
    return yield* HttpApiClient.makeWith(commerceSearchApi, { httpClient });
  }),
);
