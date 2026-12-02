import { getOAuthProviderApi, oauthProvider } from '@better-auth/oauth-provider';
import type { OAuthOptions, Scope } from '@better-auth/oauth-provider';
import type { GenericEndpointContext } from 'better-auth';
import { APIError, createAuthEndpoint, isAPIError } from 'better-auth/api';
import { Effect, flow, Predicate, Schema } from 'effect';

export const STOREFRONT_OAUTH_SCOPE = 'storefront';
export const STOREFRONT_OAUTH_BASE_PATH = '/shell-super-app-api/oauth';
export const STOREFRONT_OAUTH_REFERENCE_PREFIX = 'better-auth-oauth-access-token:';
const opaqueTokenPrefix = 'ontos_sf_';
const tokenFormat = /^[Bb][Ee][Aa][Rr][Ee][Rr] (?<token>[A-Za-z0-9_-]+)$/u;
const bearerProfile = Schema.Struct({
  aud: Schema.optionalKey(Schema.Undefined),
  client_id: Schema.NonEmptyString,
  scope: Schema.Literal(STOREFRONT_OAUTH_SCOPE),
  sid: Schema.optionalKey(Schema.Undefined),
  sub: Schema.optionalKey(Schema.Undefined),
  token_type: Schema.Literal('Bearer'),
});
const unauthorized = () => new APIError('UNAUTHORIZED');
const nativeFailure = (cause: unknown) => (isAPIError(cause) ? cause : new APIError('INTERNAL_SERVER_ERROR'));
const awaitNative = <A>(call: () => A) =>
  Effect.tryPromise({
    catch: nativeFailure,
    try: flow(call, Promise.resolve.bind<PromiseConstructor, [], [A], Promise<Awaited<A>>>(Promise)),
  }).pipe(
    Effect.timeoutOrElse({
      duration: '5 seconds',
      orElse: () => Effect.fail(new APIError('INTERNAL_SERVER_ERROR')),
    }),
  );

export interface StorefrontBearerIdentity {
  readonly clientId: string;
}

export interface StorefrontBearerGatewayIdentity extends StorefrontBearerIdentity {
  readonly authContextRef: string;
}

type NativeOAuthProvider = ReturnType<typeof oauthProvider<OAuthOptions<Scope[]>>>;
type StorefrontBearerEndpoint<Output> = ReturnType<
  typeof createAuthEndpoint.serverOnly<string, { method: 'POST'; requireHeaders: true }, Output>
>;

interface StorefrontBearerPlugin {
  readonly endpoints: {
    readonly inspectStorefrontBearerForGateway: StorefrontBearerEndpoint<StorefrontBearerGatewayIdentity>;
    readonly introspectStorefrontBearer: StorefrontBearerEndpoint<StorefrontBearerIdentity>;
  };
  readonly id: 'ontos-storefront-oauth-ingress';
}

export const storefrontOAuthProvider = (
  privileges: NonNullable<OAuthOptions['clientPrivileges']>,
  run: typeof Effect.runPromise,
): readonly [NativeOAuthProvider, StorefrontBearerPlugin] => {
  const options = {
    allowDynamicClientRegistration: false,
    allowUnauthenticatedClientRegistration: false,
    clientPrivileges: privileges,
    clientReference: ({ session }) => {
      const tenantId = session?.['activeTenantId'];
      return Predicate.isString(tenantId) ? tenantId : undefined;
    },
    consentPage: '/sign-in',
    grantTypes: ['client_credentials'],
    loginPage: '/sign-in',
    m2mAccessTokenExpiresIn: 300,
    prefix: { opaqueAccessToken: opaqueTokenPrefix },
    scopes: [STOREFRONT_OAUTH_SCOPE],
  } satisfies OAuthOptions<Scope[]>;
  const provider = oauthProvider<OAuthOptions<Scope[]>>(options);
  const inspect = Effect.fn('StorefrontOAuth.inspect')(function* inspect(ctx: GenericEndpointContext) {
    const token = tokenFormat.exec(ctx.headers?.get('authorization') ?? '')?.groups?.['token'];
    if (token === undefined || !token.startsWith(opaqueTokenPrefix)) {
      return yield* Effect.fail(unauthorized());
    }
    const native = getOAuthProviderApi(ctx, provider.options);
    // Native introspection reads the token and its current client on every call.
    const result = yield* awaitNative(native.requireActiveAccessToken.bind(native, token));
    if (!Schema.is(bearerProfile)(result)) {
      return yield* Effect.fail(unauthorized());
    }
    return { clientId: result.client_id, native, token };
  });

  const inspectForGateway = Effect.fn('StorefrontOAuth.inspectForGateway')(function* inspectForGateway(
    ctx: GenericEndpointContext,
  ) {
    const { clientId, native, token } = yield* inspect(ctx);
    const hash = yield* awaitNative(
      native.hashToken.bind(native, token.slice(opaqueTokenPrefix.length), 'access_token'),
    );
    return { authContextRef: `${STOREFRONT_OAUTH_REFERENCE_PREFIX}${hash}`, clientId };
  });
  const introspect = (ctx: GenericEndpointContext) => inspect(ctx).pipe(Effect.map(({ clientId }) => ({ clientId })));
  return [
    provider,
    {
      endpoints: {
        inspectStorefrontBearerForGateway: createAuthEndpoint.serverOnly(
          { method: 'POST', requireHeaders: true },
          flow(inspectForGateway, run),
        ),
        introspectStorefrontBearer: createAuthEndpoint.serverOnly(
          { method: 'POST', requireHeaders: true },
          flow(introspect, run),
        ),
      },
      id: 'ontos-storefront-oauth-ingress',
    },
  ] as const;
};
