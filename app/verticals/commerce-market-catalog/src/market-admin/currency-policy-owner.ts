import { Effect, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { CurrencyConflict, CurrencyResponse, EligibleCurrencies } from '@app/commerce-market-catalog/currency-save';
import type {
  CurrencyConflictReason,
  CurrencyRequest,
  EligibilityRequest,
} from '@app/commerce-market-catalog/currency-save';

export type CurrencySaveFailure = 'forbidden' | 'unavailable' | CurrencyConflictReason;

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
      const { reason } = yield* Schema.decodeUnknownEffect(CurrencyConflict)(yield* response.json);
      return yield* Effect.fail(reason);
    }
    if (response.status !== 200) {
      return yield* Effect.fail('unavailable' as const);
    }
    return yield* Schema.decodeUnknownEffect(CurrencyResponse)(yield* response.json);
  },
  Effect.mapError((failure): CurrencySaveFailure =>
    failure === 'forbidden' || Schema.is(CurrencyConflict.fields.reason)(failure) ? failure : 'unavailable',
  ),
);

/** The Shell's own answer, from the save's gate, whether this session may save a currency; anything but 204 is no. */
export const currencyPolicyAuthority = Effect.gen(function* currencyPolicyAuthority() {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(HttpClientRequest.post('/shell-super-app-api/market-currency/authority'));
  return response.status === 204;
}).pipe(
  Effect.timeout('10 seconds'),
  Effect.orElseSucceed(() => false),
);

export const eligibleCurrencies = Effect.fn('CurrencyPolicyOwner.eligibleCurrencies')(
  function* eligibleCurrencies(query: typeof EligibilityRequest.Encoded = {}) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      yield* HttpClientRequest.bodyJson(HttpClientRequest.post('/shell-super-app-api/market-currency/eligible'), query),
    );
    if (response.status !== 200) {
      return yield* Effect.fail(response.status === 403 ? ('forbidden' as const) : ('unavailable' as const));
    }
    return yield* Schema.decodeUnknownEffect(EligibleCurrencies)(yield* response.json);
  },
  Effect.timeout('10 seconds'),
  Effect.mapError((failure) => (failure === 'forbidden' ? failure : ('unavailable' as const))),
);
