import { EligibilityRequest } from '@app/commerce-market-catalog/currency-save';
import { decodeCurrencyRequest } from './currency-save.ts';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import { ByteSize, Context, Effect, Layer, Option, Schema } from 'effect';
import { FetchHttpClient, HttpServerRequest, HttpRouter, HttpServerResponse } from 'effect/http';
import { loadOAuthServerConfig } from '../oauth-connections/server-config.ts';
import { authorizeCurrencySave } from '../auth/currency-session.ts';
import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { CurrencyConflictError } from './currency-save-flow.ts';
import { currencyRequestCookie } from './request.ts';
import { currencyFetch } from './relay.ts';
import { readEligibleCurrencies, saveCurrency } from './operations.ts';

const headers = { 'cache-control': 'no-store' };
const isConflict = Schema.is(CurrencyConflictError);
const refuse = (status: number) => HttpServerResponse.empty({ headers, status });

/** The one gate of the save and of the question whether to offer it: a same-origin AKROS session holding both actions. */
const currencySession = Effect.fn('CurrencyTransportLive.session')(function* currencySession(
  request: HttpServerRequest.HttpServerRequest,
) {
  const { issuer } = yield* loadOAuthServerConfig;
  const sessionHeaders = currencyRequestCookie(request.headers, issuer);
  if (sessionHeaders === undefined) {
    return Option.none();
  }
  const catalog = yield* (yield* ShellInstalledModuleCatalog).load;
  const session = yield* authorizeCurrencySave(sessionHeaders, catalog.composition.revision).pipe(Effect.option);
  return session.pipe(
    Option.filter(
      ({ legalEntityId, tenantId }) =>
        tenantId === currencyTarget.tenantId && legalEntityId === currencyTarget.legalEntityId,
    ),
  );
});

const save = Effect.fn('CurrencyTransportLive.POST')(
  function* save(request: HttpServerRequest.HttpServerRequest) {
    const session = yield* currencySession(request);
    if (Option.isNone(session)) {
      return refuse(403);
    }
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
      return refuse(415);
    }
    const body = yield* request.json.pipe(
      Effect.provideContext(Context.make(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(4))),
      Effect.timeout('5 seconds'),
      Effect.flatMap(decodeCurrencyRequest),
      Effect.option,
    );
    if (Option.isNone(body)) {
      return refuse(400);
    }
    const result = yield* saveCurrency(session.value, {
      ...body.value,
      legalEntityId: currencyTarget.legalEntityId,
      marketId: body.value.command.marketId,
      tenantId: currencyTarget.tenantId,
    }).pipe(Effect.provideContext(Context.make(FetchHttpClient.Fetch, yield* currencyFetch)));
    return yield* HttpServerResponse.json(result, { headers });
  },
  Effect.match({
    // A conflict names the owner state to put right, so the operator is told why instead of a bare refusal.
    onFailure: (failure) =>
      isConflict(failure)
        ? HttpServerResponse.jsonUnsafe({ reason: failure.reason }, { headers, status: 409 })
        : refuse(503),
    onSuccess: (response) => response,
  }),
);

/** Whether this session's save would pass the gate: 204 or 403 without a body, never a write. */
const authority = Effect.fn('CurrencyTransportLive.authority')(
  function* authority(request: HttpServerRequest.HttpServerRequest) {
    return refuse(Option.isSome(yield* currencySession(request)) ? 204 : 403);
  },
  // Fail closed: a page that gets no answer does not offer the consent.
  Effect.catchTag('InstalledModuleCatalogUnavailableError', () => Effect.succeed(refuse(503))),
);

const eligible = Effect.fn('CurrencyTransportLive.eligible')(function* eligible(
  request: HttpServerRequest.HttpServerRequest,
) {
  return yield* Effect.gen(function* checkEligibility() {
    const session = yield* currencySession(request);
    if (Option.isNone(session)) {
      return refuse(403);
    }
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
      return refuse(415);
    }
    const query = yield* request.json.pipe(
      Effect.provideContext(Context.make(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(4))),
      Effect.timeout('5 seconds'),
      Effect.flatMap(Schema.decodeUnknownEffect(EligibilityRequest, { onExcessProperty: 'error' })),
      Effect.option,
    );
    if (Option.isNone(query)) {
      return refuse(400);
    }
    const choices = yield* readEligibleCurrencies(session.value, query.value).pipe(
      Effect.provideContext(Context.make(FetchHttpClient.Fetch, yield* currencyFetch)),
    );
    return yield* HttpServerResponse.json(choices, { headers });
  }).pipe(
    Effect.matchEffect({
      onFailure: (failure) =>
        Effect.annotateCurrentSpan(
          'currency.eligibility.failure',
          failure === 'unavailable' ? failure : failure._tag,
        ).pipe(Effect.as(refuse(503))),
      onSuccess: Effect.succeed,
    }),
  );
});

export const CurrencyTransportLive = Layer.mergeAll(
  HttpRouter.add('POST', '/market-currency/eligible', eligible),
  HttpRouter.add('POST', '/market-currency/save', save),
  HttpRouter.add('POST', '/market-currency/authority', authority),
);
