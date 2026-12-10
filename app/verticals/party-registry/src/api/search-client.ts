import { Context, Effect, Layer, Schema } from 'effect';
import { HttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import type { HttpApiEndpoint } from 'effect/http-api';

import { CounterpartiesSearchApi } from '../../shared/apis/counterparties-search.ts';
import type { CounterpartiesProviderRequest } from '../../shared/apis/counterparties-search.ts';
import { PartiesSearchApi } from '../../shared/apis/parties-search.ts';
import type { PartiesProviderRequest } from '../../shared/apis/parties-search.ts';
import { SearchInvocationHeadersSchema } from '../../shared/apis/search-headers.ts';

export const SearchInvocationAuthoritySchema = Schema.toType(SearchInvocationHeadersSchema);
export type SearchInvocationAuthority = typeof SearchInvocationAuthoritySchema.Type;

const validateAuthority = Schema.decodeUnknownEffect(SearchInvocationAuthoritySchema, { onExcessProperty: 'error' });

const makeSearchClient = Effect.gen(function* makeSearchClient() {
  const nativeClient = yield* HttpClient.HttpClient;
  const httpClient = nativeClient.pipe(HttpClient.withScope);
  const parties = yield* HttpApiClient.makeWith(PartiesSearchApi, { httpClient });
  const counterparties = yield* HttpApiClient.makeWith(CounterpartiesSearchApi, { httpClient });
  return {
    counterparties: <Mode extends HttpApiEndpoint.ClientResponseMode = 'decoded-only'>(
      request: { readonly payload: CounterpartiesProviderRequest; readonly responseMode?: Mode },
      authority: SearchInvocationAuthority,
    ) =>
      validateAuthority(authority).pipe(
        Effect.flatMap((headers) => counterparties.counterpartiesSearch.execute({ ...request, headers })),
      ),
    parties: <Mode extends HttpApiEndpoint.ClientResponseMode = 'decoded-only'>(
      request: { readonly payload: PartiesProviderRequest; readonly responseMode?: Mode },
      authority: SearchInvocationAuthority,
    ) =>
      validateAuthority(authority).pipe(
        Effect.flatMap((headers) => parties.partiesSearch.execute({ ...request, headers })),
      ),
  };
});

type PartyRegistrySearchOperations = Effect.Success<typeof makeSearchClient>;

/** Only these two owner Search operations accept the admitted invocation authority. */
export class PartyRegistrySearchClient extends Context.Service<
  PartyRegistrySearchClient,
  PartyRegistrySearchOperations
>()('@app/party-registry/api/search-client/PartyRegistrySearchClient') {}

export const PartyRegistrySearchClientLive = Layer.effect(PartyRegistrySearchClient, makeSearchClient);
