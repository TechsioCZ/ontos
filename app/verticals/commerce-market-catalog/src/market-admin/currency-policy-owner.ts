import { Effect, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { CurrencyResponse } from '@app/commerce-market-catalog/currency-save';
import type { CurrencyRequest } from '@app/commerce-market-catalog/currency-save';

export const currencyPolicyOwner = Effect.fn('CurrencyPolicyOwner.currencyPolicyOwner')(
  function* currencyPolicyOwner(command: typeof CurrencyRequest.Encoded.command) {
    const client = yield* HttpClient.HttpClient;
    const request = yield* HttpClientRequest.bodyJson(
      HttpClientRequest.post('/shell-super-app-api/market-currency/save'),
      { command, consent: 'extend-tenant-support-and-reconcile-seller' },
    );
    // A timed-out save may have committed; never replay this POST automatically.
    const response = yield* client.execute(request).pipe(Effect.timeout('30 seconds'));
    if (response.status === 403) {
      return yield* Effect.fail('forbidden' as const);
    }
    if (response.status === 409) {
      return yield* Effect.fail('conflict' as const);
    }
    if (response.status !== 200) {
      return yield* Effect.fail('unavailable' as const);
    }
    return yield* Schema.decodeUnknownEffect(CurrencyResponse)(yield* response.json);
  },
  Effect.mapError((failure) =>
    failure === 'forbidden' || failure === 'conflict' ? failure : ('unavailable' as const),
  ),
);
