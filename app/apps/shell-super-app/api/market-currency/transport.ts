import { decodeCurrencyRequest, currencyTarget } from '@app/commerce-market-catalog/currency-save';
import { ByteSize, Effect } from 'effect';
import { FetchHttpClient, HttpServerRequest, HttpRouter, HttpServerResponse } from 'effect/http';
import { loadOAuthServerConfig } from '../oauth-connections/server-config.ts';
import { makeCurrencySavePreflight } from '../auth/currency-session.ts';
import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { currencyRequestCookie } from './request.ts';
import { currencyFetch } from './relay.ts';
import { saveCurrency } from './operations.ts';

const headers = { 'cache-control': 'no-store' };
const refuse = (status: number) => HttpServerResponse.empty({ headers, status });
export const CurrencyTransportLive = HttpRouter.add('POST', '/market-currency/save', (request) =>
  Effect.gen(function* () {
    const { issuer } = yield* loadOAuthServerConfig;
    const sessionHeaders = currencyRequestCookie(request.headers, issuer);
    if (!sessionHeaders) return refuse(403);
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') return refuse(415);
    const body = yield* request.json.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(4)),
      Effect.timeout('5 seconds'),
      Effect.flatMap(decodeCurrencyRequest),
      Effect.option,
    );
    if (body._tag === 'None') return refuse(400);
    const catalog = yield* (yield* ShellInstalledModuleCatalog).load;
    const session = yield* makeCurrencySavePreflight(sessionHeaders, catalog.composition.revision).pipe(
      Effect.mapError(() => 'forbidden' as const),
    );
    const result = yield* saveCurrency(session, {
      ...body.value,
      marketId: body.value.command.marketId,
      tenantId: currencyTarget.tenantId,
      legalEntityId: currencyTarget.legalEntityId,
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, yield* currencyFetch));
    return yield* HttpServerResponse.json(result, { headers });
  }).pipe(
    Effect.catch((error) => Effect.succeed(refuse(error === 'forbidden' ? 403 : error === 'conflict' ? 409 : 503))),
  ),
);
