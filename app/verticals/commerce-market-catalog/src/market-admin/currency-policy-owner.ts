import { Effect, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { CurrencyResponse, type CurrencyRequest } from './currency-save.ts';

export const currencyPolicyOwner = (command: typeof CurrencyRequest.Encoded.command) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const request = yield* HttpClientRequest.bodyJson(
      HttpClientRequest.post('/shell-super-app-api/market-currency/save'),
      { command, consent: 'extend-tenant-support-and-reconcile-seller' },
    );
    const response = yield* client.execute(request);
    if (response.status !== 200)
      return yield* Effect.fail(
        response.status === 403
          ? ('forbidden' as const)
          : response.status === 409
            ? ('conflict' as const)
            : ('unavailable' as const),
      );
    return yield* Schema.decodeUnknownEffect(CurrencyResponse)(yield* response.json);
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.mapError((error) => (error === 'forbidden' || error === 'conflict' ? error : ('unavailable' as const))),
  );
