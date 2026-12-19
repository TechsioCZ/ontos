import { PrincipalResolver } from '@app/core-runtime';
import type { PrincipalResolutionError } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import type { StorefrontClientTokenRequestSchema } from '@app/shared-contracts/storefront-client-token';
import { Effect, Exit, Match, Option, Redacted, Schema } from 'effect';

import { ultramodernDeliveryUnit } from '../../../shared/ultramodern-build.ts';
import { ShellInstalledModuleCatalog } from '../../modules/installed-module-catalog.ts';
import { ApiKeyService } from '../api-key-service.ts';
import { admitIntegrationCredential } from '../gateway-delegation-policy.ts';
import { issueStorefrontAccessTokenAssertion } from '../gateway-issuer.ts';
import { API_KEY_REFERENCE_PREFIX, StorefrontClientAdmission } from './admission.ts';
import type { StorefrontClientRefused } from './admission.ts';
import { parseBasicClientCredentials } from './basic-credentials.ts';
import type { BasicClientCredentials } from './basic-credentials.ts';
import { StorefrontClientTokenThrottle } from './limits.ts';
import type { StorefrontClientTokenLimits } from './limits.ts';

/*
 * OAuth 2.0 Client Credentials as a face of the managed API key lifecycle: `client_id` is the service Principal,
 * `client_secret` its API key. Every issuance reads the Current facts; nothing is cached.
 */

export class StorefrontClientTokenRefusal extends Schema.TaggedError<StorefrontClientTokenRefusal>()(
  'StorefrontClientTokenRefusal',
  {
    error: Schema.Literals([
      'invalid_client',
      'invalid_request',
      'invalid_scope',
      'temporarily_unavailable',
      'unauthorized_client',
      'unsupported_grant_type',
    ]),
    retryAfterSeconds: Schema.optionalKey(Schema.Int),
  },
) {}

const refuse = (error: StorefrontClientTokenRefusal['error']) => new StorefrontClientTokenRefusal({ error });

/** Only the failure class is logged: failure values can carry the secret or the signed token. */
const unavailable = (failure: { readonly _tag: string }) =>
  Effect.annotateLogs(Effect.logWarning('Storefront client token issuance is unavailable'), {
    failure: failure._tag,
  }).pipe(Effect.andThen(Effect.fail(refuse('temporarily_unavailable'))));

type TokenRequest = typeof StorefrontClientTokenRequestSchema.Type;

const requireClientCredentialsGrant = (payload: TokenRequest) => {
  if (payload.client_secret !== undefined || payload.grant_type === undefined) {
    return Effect.fail(refuse('invalid_request'));
  }
  if (payload.grant_type !== 'client_credentials') {
    return Effect.fail(refuse('unsupported_grant_type'));
  }
  if (payload.scope === undefined) {
    return payload.storefront_application_id === undefined ? Effect.undefined : Effect.fail(refuse('invalid_request'));
  }
  return Effect.fail(refuse('invalid_scope'));
};

const principalRefusal = (error: PrincipalResolutionError) =>
  Match.value(error).pipe(
    Match.tags({
      PrincipalBindingAmbiguousError: () => Effect.fail(refuse('invalid_client')),
      PrincipalBindingInactiveError: () => Effect.fail(refuse('invalid_client')),
      PrincipalBindingMissingError: () => Effect.fail(refuse('invalid_client')),
      PrincipalInactiveError: () => Effect.fail(refuse('unauthorized_client')),
      PrincipalResolverUnavailableError: unavailable,
      TenantInactiveError: () => Effect.fail(refuse('unauthorized_client')),
    }),
    Match.exhaustive,
  );

/** Client authentication: the secret is a usable API key of the very Principal `client_id` names. */
const authenticateClient = Effect.fn('StorefrontClientToken.authenticate')(function* authenticateClient(
  credentials: BasicClientCredentials,
) {
  const keys = yield* ApiKeyService;
  const verified = yield* keys.verify(Redacted.value(credentials.secret)).pipe(
    Effect.catchTags({
      ApiKeyCredentialInvalidError: () => Effect.fail(refuse('invalid_client')),
      ApiKeyProviderUnavailableError: unavailable,
      ApiKeyRateLimitedError: unavailable,
      ApiKeyStateInconsistentError: unavailable,
    }),
  );
  const identity = yield* (yield* PrincipalResolver)
    .resolveBetterAuthApiKey(verified.providerKeyId)
    .pipe(Effect.catch(principalRefusal));
  if (identity.principalId !== credentials.clientId) {
    return yield* refuse('invalid_client');
  }
  // A module deployment credential acts only through the delegated endpoint.
  yield* admitIntegrationCredential(verified.providerKeyId).pipe(
    Effect.catchTag('GatewayDelegationError', (error) =>
      error.code === 'forbidden' ? Effect.fail(refuse('unauthorized_client')) : unavailable(error),
    ),
  );
  if (identity.principalKind !== 'service') {
    return yield* refuse('unauthorized_client');
  }
  return { identity, providerKeyId: verified.providerKeyId };
});

const failedAuthentication = <A>(exit: Exit.Exit<A, StorefrontClientTokenRefusal>) =>
  exit.pipe(
    Exit.findErrorOption,
    Option.exists((refusal) => refusal.error === 'invalid_client'),
  );

const clientRefusal = ({ reason }: StorefrontClientRefused) =>
  Effect.fail(
    // The company is the one thing the request itself chooses.
    refuse(
      reason === 'company_required' || reason === 'company_not_allowed' ? 'invalid_request' : 'unauthorized_client',
    ),
  );

const admittedRevision = Effect.fn('StorefrontClientToken.admittedRevision')(function* admittedRevision() {
  const { composition } = yield* (yield* ShellInstalledModuleCatalog).load.pipe(Effect.catch(unavailable));
  if (
    composition.shell.deployment.appId !== ultramodernDeliveryUnit.appId ||
    composition.shell.deployment.buildMarker !== ultramodernDeliveryUnit.buildMarker
  ) {
    return yield* unavailable({ _tag: 'ShellReleaseNotAdmitted' });
  }
  return composition.revision;
});

export const issueStorefrontClientToken = Effect.fn('StorefrontClientToken.issue')(function* issueToken(input: {
  readonly authorization: Redacted.Redacted | undefined;
  readonly limits: StorefrontClientTokenLimits;
  readonly payload: TokenRequest;
  readonly source: string;
}) {
  const { payload } = input;
  yield* requireClientCredentialsGrant(payload);
  const parsed = parseBasicClientCredentials(input.authorization);
  if (Option.isNone(parsed)) {
    return yield* refuse('invalid_client');
  }
  const credentials = parsed.value;
  if (payload.client_id !== undefined && payload.client_id !== credentials.clientId) {
    return yield* refuse('invalid_request');
  }
  const reserveAttempt = (yield* StorefrontClientTokenThrottle)
    .reserveAttempt(input.source, input.limits)
    .pipe(
      Effect.mapError(
        ({ retryAfterSeconds }) =>
          new StorefrontClientTokenRefusal({ error: 'temporarily_unavailable', retryAfterSeconds }),
      ),
    );
  // Only a failed authentication keeps the slot; an outage or an interruption must not lock the client out.
  const { identity, providerKeyId } = yield* Effect.acquireUseRelease(
    reserveAttempt,
    () => authenticateClient(credentials),
    (releaseAttempt, exit) => (failedAuthentication(exit) ? Effect.void : releaseAttempt),
  );
  const client = yield* (yield* StorefrontClientAdmission)
    .requireCurrent({
      legalEntityId: payload.legal_entity_id,
      principalId: identity.principalId,
      tenantId: identity.tenantId,
    })
    .pipe(Effect.catchTags({ StorefrontClientRefused: clientRefusal, StorefrontClientUnavailable: unavailable }));
  const issued = yield* issueStorefrontAccessTokenAssertion({
    compositionRevision: yield* admittedRevision(),
    principal: {
      authBindingId: identity.authBindingId,
      authContextRef: `${API_KEY_REFERENCE_PREFIX}${providerKeyId}`,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key' as const,
      legalEntityId: client.legalEntityId,
      principalId: identity.principalId,
      tenantId: identity.tenantId,
      trustedStorefrontId: client.storefrontAppId,
      trustedStorefrontResourceId: client.storefrontApplicationId,
    },
  }).pipe(Effect.catchTag('GatewayIssuerError', unavailable));
  return {
    access_token: issued.token,
    expires_in: GATEWAY_ASSERTION_TTL_SECONDS,
    token_type: 'Bearer' as const,
  };
});
