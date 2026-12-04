import {
  STOREFRONT_SEARCH_PARSE_OPTIONS,
  StorefrontFullSearchRequestSchema,
  StorefrontListingRequestSchema,
  StorefrontSuggestionsRequestSchema,
} from '@app/commerce-search/contracts/storefront-search';
import { moduleReleaseFetch } from '@app/core-runtime/unit-service-fetch';
import { Effect, Layer, Predicate, Redacted, Schema } from 'effect';
import type { HttpServerRequest } from 'effect/http';
import { HttpRouter, HttpServerResponse } from 'effect/http';

import { relayModuleResponse } from '../../src/module-api/response-relay.ts';
import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { issueStorefrontOperationGatewayContextAssertion } from './gateway-issuer.ts';
import { StorefrontOAuthRequestScopeSchema } from './storefront-oauth-admission.ts';
import { oauthFailureResponse, oauthHttpFailure, storefrontOAuthCorrelation } from './storefront-oauth-http.ts';

const storefrontSearchAudience = 'commerce-search';
const storefrontSearchModuleId = 'commerce.search';
type IssueAssertion = typeof issueStorefrontOperationGatewayContextAssertion;

interface RelayPorts<R> {
  readonly fetchRelease: typeof moduleReleaseFetch;
  readonly issueAssertion: (
    input: Parameters<IssueAssertion>[0],
  ) => Effect.Effect<{ readonly token: string }, Effect.Error<ReturnType<IssueAssertion>>, R>;
}

const RequestSchema = Schema.Struct({ payload: Schema.Unknown, scope: StorefrontOAuthRequestScopeSchema });

/** Finite ingress: raw machine bearers are never relayed and cannot choose an owner or route. */
const storefrontSearch = <R, S extends Schema.ConstraintCodec<unknown, unknown>>(
  ports: RelayPorts<R>,
  ownerPath: string,
  payload: S,
) => {
  const PayloadJson = Schema.fromJsonString(payload);
  return Effect.fn('StorefrontOAuth.search')(
    function* relaySearch(request: HttpServerRequest.HttpServerRequest) {
      if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
        return yield* oauthHttpFailure(400)();
      }
      const input = yield* request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(RequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS)),
        Effect.mapError((cause) => oauthHttpFailure(400)(Redacted.make(cause))),
      );
      const body = yield* Schema.decodeUnknownEffect(
        payload,
        STOREFRONT_SEARCH_PARSE_OPTIONS,
      )(input.payload).pipe(
        Effect.flatMap(Schema.encodeEffect(PayloadJson, STOREFRONT_SEARCH_PARSE_OPTIONS)),
        Effect.mapError((cause) => oauthHttpFailure(400)(Redacted.make(cause))),
      );
      const catalog = yield* ShellInstalledModuleCatalog.pipe(
        Effect.flatMap(({ load }) => load),
        Effect.mapError(oauthHttpFailure(503)),
      );
      const target = catalog.composition.modules.find(
        (module) =>
          module.moduleId === storefrontSearchModuleId && module.deployment.appId === storefrontSearchAudience,
      );
      if (target === undefined) {
        return yield* oauthHttpFailure(503)();
      }
      const headers = new Headers(request.headers);
      const correlation = yield* storefrontOAuthCorrelation;
      headers.set('x-correlation-id', correlation);
      const assertion = yield* ports
        .issueAssertion({
          audience: storefrontSearchAudience,
          catalog,
          headers,
          scope: input.scope,
        })
        .pipe(
          Effect.mapError((cause) =>
            oauthHttpFailure(Predicate.isTagged(cause, 'StorefrontOAuthAdmissionError') ? cause.status : 503)(cause),
          ),
        );
      const response = yield* ports
        .fetchRelease(
          new Request(`https://module.invalid${ownerPath}`, {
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
        )
        .pipe(Effect.mapError(oauthHttpFailure(503)));
      const relayed = relayModuleResponse(response);
      relayed.headers.delete('etag');
      return HttpServerResponse.fromWeb(relayed);
    },
    Effect.match({ onFailure: oauthFailureResponse, onSuccess: (response) => response }),
  );
};

export const makeStorefrontSearchOAuthTransport = <R>(ports: RelayPorts<R>) =>
  Layer.mergeAll(
    HttpRouter.add(
      'POST',
      '/oauth/storefront/search',
      storefrontSearch(ports, '/commerce-search-api/reads/storefront-product-search', StorefrontListingRequestSchema),
    ),
    HttpRouter.add(
      'POST',
      '/oauth/storefront/search/full',
      storefrontSearch(ports, '/commerce-search-api/reads/storefront-search', StorefrontFullSearchRequestSchema),
    ),
    HttpRouter.add(
      'POST',
      '/oauth/storefront/search/suggestions',
      storefrontSearch(
        ports,
        '/commerce-search-api/reads/storefront-search-suggestions',
        StorefrontSuggestionsRequestSchema,
      ),
    ),
  );

export const StorefrontSearchOAuthTransportLive = makeStorefrontSearchOAuthTransport({
  fetchRelease: moduleReleaseFetch,
  issueAssertion: issueStorefrontOperationGatewayContextAssertion,
});
