import { PrincipalIdSchema } from '@app/core-runtime/access/ids';
import {
  bindStorefrontOAuthClient,
  loadStorefrontOAuthClientForAdministration,
  revokeStorefrontOAuthClientBinding,
} from '@app/core-runtime/auth/storefront-oauth-client-binding';
import { Effect, Layer, Predicate, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { AuthConfig } from './config.ts';
import { AuthenticationService, StorefrontOAuthIssuer } from './service.ts';
import {
  NativeAuthErrorStatus,
  oauthFailureResponse,
  oauthHttpFailure,
  oauthNativeCall,
  oauthNoStore,
  storefrontOAuthCorrelation,
} from './storefront-oauth-http.ts';
import { STOREFRONT_OAUTH_BASE_PATH, STOREFRONT_OAUTH_SCOPE } from './storefront-oauth-provider.ts';

const clientId = Schema.String.check(Schema.isPattern(/^[\w-]{1,200}$/u)).pipe(Schema.brand('StorefrontOAuthClientId'));
const name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100), Schema.isTrimmed());
const AdminCommandSchema = Schema.Union([
  Schema.Struct({ command: Schema.Literal('provision'), name, principalId: PrincipalIdSchema }),
  Schema.Struct({ clientId, command: Schema.Literal('disable') }),
  Schema.Struct({ clientId, command: Schema.Literal('replace'), name }),
]);

const providerFailure = (cause: unknown) =>
  oauthHttpFailure(
    Schema.is(NativeAuthErrorStatus)(cause) && ['UNAUTHORIZED', 'FORBIDDEN'].includes(cause.status) ? 403 : 503,
  )(cause);

// Machine credentials are issued only to operators using a non-browser client. Browser traffic
// cannot use ambient cookies to trigger issuance or receive a one-time client secret.
const machineTransport = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers['origin'] === undefined && request.headers['sec-fetch-site'] === undefined;

const administerStorefrontClient = Effect.fn('StorefrontOAuth.administerClient')(function* administer(
  request: HttpServerRequest.HttpServerRequest,
) {
  const issuer = yield* StorefrontOAuthIssuer;
  const authentication = yield* AuthenticationService;
  if (!machineTransport(request) || request.headers['content-type']?.split(';')[0] !== 'application/json') {
    return yield* oauthHttpFailure(403)();
  }
  const sessionHeaders = new Headers();
  const { cookie } = request.headers;
  if (cookie !== undefined) {
    sessionHeaders.set('cookie', cookie);
  }
  const session = yield* authentication
    .resolveTenantContext(sessionHeaders)
    .pipe(Effect.mapError(oauthHttpFailure(403)));
  if (session.state !== 'authenticated' || session.principal.authMethod !== 'session') {
    return yield* oauthHttpFailure(403)();
  }
  const { tenantId } = session.principal;
  const command = yield* request.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AdminCommandSchema, { onExcessProperty: 'error' })),
    Effect.mapError(oauthHttpFailure(400)),
  );
  const predecessor =
    command.command === 'provision'
      ? undefined
      : yield* loadStorefrontOAuthClientForAdministration({
          clientId: command.clientId,
          tenantId,
        }).pipe(Effect.mapError((cause) => oauthHttpFailure(cause.reason === 'ineligible' ? 403 : 503)(cause)));
  if (predecessor !== undefined && command.command !== 'provision') {
    if (command.command === 'replace' && predecessor.status !== 'active') {
      return yield* oauthHttpFailure(409)();
    }
    yield* oauthNativeCall(
      issuer.adminUpdateOAuthClient.bind(undefined, {
        body: { client_id: command.clientId, update: { disabled: true } },
        headers: sessionHeaders,
      }),
      providerFailure,
    );
    const revoked = yield* revokeStorefrontOAuthClientBinding({
      authBindingId: predecessor.authBindingId,
      tenantId,
    }).pipe(Effect.mapError(oauthHttpFailure(503)));
    if (command.command === 'disable') {
      return HttpServerResponse.empty({ headers: oauthNoStore, status: 204 });
    }
    if (!revoked) {
      return yield* oauthHttpFailure(409)();
    }
  }
  if (command.command === 'disable') {
    return yield* oauthHttpFailure(403)();
  }
  const principalId = command.command === 'provision' ? command.principalId : predecessor?.principalId;
  if (principalId === undefined) {
    return yield* oauthHttpFailure(403)();
  }
  // Grant native issuance scopes only after Core binds the service Principal.
  const client = yield* oauthNativeCall(
    issuer.adminCreateOAuthClient.bind(undefined, {
      body: {
        client_name: command.name,
        grant_types: ['client_credentials'],
        token_endpoint_auth_method: 'client_secret_basic',
      },
      headers: sessionHeaders,
    }),
    providerFailure,
  );
  if (!Predicate.isString(client.client_secret)) {
    return yield* oauthHttpFailure(503)();
  }
  const correlationId = yield* storefrontOAuthCorrelation;
  const binding = yield* bindStorefrontOAuthClient({
    operatorScope: { ...session.principal, correlationId },
    principalId,
    providerSubjectId: client.client_id,
  }).pipe(Effect.mapError((cause) => oauthHttpFailure(cause.reason === 'ineligible' ? 403 : 503)(cause)));
  yield* oauthNativeCall(
    issuer.adminUpdateOAuthClient.bind(undefined, {
      body: { client_id: client.client_id, update: { client_credentials_scopes: [STOREFRONT_OAUTH_SCOPE] } },
      headers: sessionHeaders,
    }),
    providerFailure,
  );
  return HttpServerResponse.jsonUnsafe(
    {
      authBindingId: binding.authBindingId,
      clientId: client.client_id,
      clientSecret: client.client_secret,
      principalId,
      tenantId,
    },
    { headers: oauthNoStore, status: 201 },
  );
});

const nativeEndpoint = (path: string) =>
  Effect.fn('StorefrontOAuth.providerEndpoint')(
    function* dispatch(request: HttpServerRequest.HttpServerRequest) {
      const config = yield* AuthConfig;
      const issuer = yield* StorefrontOAuthIssuer;
      if (!machineTransport(request)) {
        return yield* oauthHttpFailure(403)();
      }
      const webRequest = yield* HttpServerRequest.toWeb(request).pipe(Effect.mapError(oauthHttpFailure(400)));
      const upstream = new Request(new URL(`${STOREFRONT_OAUTH_BASE_PATH}${path}`, config.baseUrl), webRequest);
      upstream.headers.delete('cookie');
      const response = yield* oauthNativeCall(issuer.handler.bind(undefined, upstream), oauthHttpFailure(503));
      return HttpServerResponse.fromWeb(response);
    },
    Effect.match({ onFailure: oauthFailureResponse, onSuccess: (response) => response }),
  );

export const StorefrontOAuthTransportLive = Layer.mergeAll(
  HttpRouter.add('POST', '/oauth/oauth2/token', nativeEndpoint('/oauth2/token')),
  HttpRouter.add('POST', '/oauth/oauth2/revoke', nativeEndpoint('/oauth2/revoke')),
  HttpRouter.add('POST', '/oauth/oauth2/introspect', nativeEndpoint('/oauth2/introspect')),
  HttpRouter.add(
    'GET',
    '/oauth/.well-known/oauth-authorization-server',
    nativeEndpoint('/.well-known/oauth-authorization-server'),
  ),
  HttpRouter.add('POST', '/oauth/clients', (request) =>
    administerStorefrontClient(request).pipe(
      Effect.match({ onFailure: oauthFailureResponse, onSuccess: (response) => response }),
    ),
  ),
);
