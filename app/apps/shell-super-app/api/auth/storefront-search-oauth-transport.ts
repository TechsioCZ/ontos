import { StorefrontProductSearchRequestSchema } from '@app/commerce-search/api/storefront-product-search';
import { moduleReleaseFetch } from '@app/core-runtime/unit-service-fetch';
import { Effect, Predicate, Schema } from 'effect';
import type { HttpServerRequest } from 'effect/http';
import { HttpRouter, HttpServerResponse } from 'effect/http';

import { relayModuleResponse } from '../../src/module-api/response-relay.ts';
import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { issueStorefrontOperationGatewayContextAssertion } from './gateway-issuer.ts';
import { StorefrontOAuthRequestScopeSchema } from './storefront-oauth-admission.ts';
import { oauthFailureResponse, oauthHttpFailure, storefrontOAuthCorrelation } from './storefront-oauth-http.ts';

const storefrontSearchAudience = 'commerce-search';
const storefrontSearchModuleId = 'commerce.search';
const storefrontSearchPath = '/commerce-search-api/reads/storefront-product-search';
const RequestSchema = Schema.Struct({
  payload: StorefrontProductSearchRequestSchema,
  scope: StorefrontOAuthRequestScopeSchema,
});
const PayloadJson = Schema.fromJsonString(StorefrontProductSearchRequestSchema);

/** Finite ingress: raw machine bearers are never relayed and cannot choose an owner or route. */
const storefrontSearch = Effect.fn('StorefrontOAuth.search')(
  function* storefrontSearch(request: HttpServerRequest.HttpServerRequest) {
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
      return yield* oauthHttpFailure(400)();
    }
    const input = yield* request.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(RequestSchema, { onExcessProperty: 'error' })),
      Effect.mapError(oauthHttpFailure(400)),
    );
    const catalog = yield* ShellInstalledModuleCatalog.pipe(
      Effect.flatMap(({ load }) => load),
      Effect.mapError(oauthHttpFailure(503)),
    );
    const target = catalog.composition.modules.find(
      (module) => module.moduleId === storefrontSearchModuleId && module.deployment.appId === storefrontSearchAudience,
    );
    if (target === undefined) {
      return yield* oauthHttpFailure(503)();
    }
    const headers = new Headers(request.headers);
    const responseCorrelation = headers.get('x-correlation-id');
    const correlation =
      responseCorrelation !== null && /^[\w.:/-]{1,128}$/u.test(responseCorrelation)
        ? responseCorrelation
        : yield* storefrontOAuthCorrelation;
    headers.set('x-correlation-id', correlation);
    const assertion = yield* issueStorefrontOperationGatewayContextAssertion({
      audience: storefrontSearchAudience,
      catalog,
      headers,
      scope: input.scope,
    }).pipe(
      Effect.mapError((cause) =>
        oauthHttpFailure(Predicate.isTagged(cause, 'StorefrontOAuthAdmissionError') ? cause.status : 503)(cause),
      ),
    );
    const body = yield* Schema.encodeUnknownEffect(PayloadJson)(input.payload).pipe(
      Effect.mapError(oauthHttpFailure(400)),
    );
    const response = yield* moduleReleaseFetch(
      new Request(`https://module.invalid${storefrontSearchPath}`, {
        body,
        headers: {
          authorization: `Bearer ${assertion.token}`,
          'content-type': 'application/json',
          'x-correlation-id': correlation,
          'x-ontos-composition-revision': catalog.composition.revision,
        },
        method: 'POST',
        redirect: 'manual',
      }),
      target,
    ).pipe(Effect.mapError(oauthHttpFailure(503)));
    return HttpServerResponse.fromWeb(relayModuleResponse(response)).pipe(
      HttpServerResponse.setHeader('cache-control', 'no-store'),
    );
  },
  Effect.match({ onFailure: oauthFailureResponse, onSuccess: (response) => response }),
);

export const StorefrontSearchOAuthTransportLive = HttpRouter.add('POST', '/oauth/storefront/search', storefrontSearch);
