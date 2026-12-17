import { decodeCurrencyRequest } from './currency-save.ts';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import { ByteSize, Context, Effect, Option } from 'effect';
import { FetchHttpClient, HttpServerRequest, HttpRouter, HttpServerResponse } from 'effect/http';
import { loadOAuthServerConfig } from '../oauth-connections/server-config.ts';
import { authorizeCurrencySave } from '../auth/currency-session.ts';
import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { currencyRequestCookie } from './request.ts';
import { currencyFetch } from './relay.ts';
import { saveCurrency } from './operations.ts';

const headers = { 'cache-control': 'no-store' };
const refuse = (status: number) => HttpServerResponse.empty({ headers, status });
const save = Effect.fn('CurrencyTransportLive.POST')(
  function* save(request: HttpServerRequest.HttpServerRequest) {
    const { issuer } = yield* loadOAuthServerConfig;
    const sessionHeaders = currencyRequestCookie(request.headers, issuer);
    if (sessionHeaders === undefined) {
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
    const catalog = yield* (yield* ShellInstalledModuleCatalog).load;
    const session = yield* authorizeCurrencySave(sessionHeaders, catalog.composition.revision).pipe(Effect.option);
    if (Option.isNone(session)) {
      return refuse(403);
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
    onFailure: (failure) => {
      if (failure === 'forbidden') {
        return refuse(403);
      }
      return refuse(failure === 'conflict' ? 409 : 503);
    },
    onSuccess: (response) => response,
  }),
);
export const CurrencyTransportLive = HttpRouter.add('POST', '/market-currency/save', save);
