import { PrincipalResolver } from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { STOREFRONT_API_AUDIENCE } from '@app/shared-contracts';
import { DateTime, Effect, Redacted } from 'effect';

import { ApiKeyService } from '../api-key-service.ts';
import { admitStorefrontAccessToken, gatewayNow, verifyModuleSourceAssertion } from '../gateway-assertion-evidence.ts';
import {
  bindingsUnavailable,
  delegationForbidden,
  delegationUnavailable,
  GatewayDelegationError,
} from '../gateway-delegation-errors.ts';
import { loadGatewayModuleBindings } from '../gateway-delegation-policy.ts';
import { StorefrontClientAdmission } from '../storefront-client/admission.ts';

/*
 * The customer context a storefront requests through the Commerce Storefront API: the caller proves it is that edge
 * with its module credential, and presents the storefront's access token as the channel client.
 */

export interface ChannelClientWorkload {
  readonly legalEntityId: string;
  /** The storefront client, without company or Storefront: the workload the per-Tenant grants are matched against. */
  readonly principal: TrustedPrincipalContext;
  readonly trustedStorefrontId: string;
}

const authenticateEdgeModule = Effect.fn('ExternalIdentityChannelClient.authenticateEdge')(function* authenticateEdge(
  apiKey: Redacted.Redacted<string | undefined>,
  compositionRevision: string,
) {
  const rawKey = Redacted.value(apiKey);
  if (rawKey === undefined || rawKey.trim().length === 0) {
    return yield* new GatewayDelegationError({ code: 'authentication_required', reason: 'module_credential_unbound' });
  }
  const keys = yield* ApiKeyService;
  const verified = yield* keys.verify(rawKey).pipe(
    Effect.catchTags({
      ApiKeyCredentialInvalidError: (cause) =>
        Effect.fail(
          new GatewayDelegationError({ cause, code: 'authentication_required', reason: 'module_credential_unbound' }),
        ),
      ApiKeyProviderUnavailableError: (cause) => Effect.fail(delegationUnavailable('key_provider_unavailable')(cause)),
      ApiKeyRateLimitedError: (cause) => Effect.fail(delegationUnavailable('key_provider_unavailable')(cause)),
      ApiKeyStateInconsistentError: (cause) => Effect.fail(delegationUnavailable('key_state_inconsistent')(cause)),
    }),
  );
  // Bindings are derived from the attested enrolment and the installed release, so a bound edge is the installed build.
  const bindings = yield* loadGatewayModuleBindings.pipe(Effect.mapError(bindingsUnavailable));
  const binding = bindings.find((candidate) => candidate.providerKeyId === verified.providerKeyId);
  if (binding === undefined) {
    return yield* delegationForbidden('module_credential_unbound')();
  }
  if (binding.sourceAppId !== STOREFRONT_API_AUDIENCE || binding.compositionRevision !== compositionRevision) {
    return yield* delegationForbidden('module_credential_not_admitted')();
  }
  const caller = yield* (yield* PrincipalResolver)
    .resolveBetterAuthApiKey(verified.providerKeyId)
    .pipe(Effect.mapError(delegationForbidden('caller_principal_unresolved')));
  if (caller.principalKind !== 'service') {
    return yield* delegationForbidden('caller_not_service')();
  }
  // A storefront client's key is accepted only by the token endpoint, even if it was enrolled as a module credential.
  const storefrontClient = yield* (yield* StorefrontClientAdmission)
    .isStorefrontClient(caller)
    .pipe(Effect.mapError(delegationUnavailable('caller_principal_unavailable')));
  if (storefrontClient) {
    return yield* delegationForbidden('module_credential_not_admitted')();
  }
  return binding;
});

export const admitChannelClient = Effect.fn('ExternalIdentityChannelClient.admit')(function* admit(input: {
  readonly apiKey: Redacted.Redacted<string | undefined>;
  readonly channelClient: Redacted.Redacted;
  readonly compositionRevision: string;
  readonly legalEntityId: string;
}): Effect.fn.Return<
  ChannelClientWorkload,
  GatewayDelegationError,
  | Effect.Services<ReturnType<typeof authenticateEdgeModule>>
  | Effect.Services<ReturnType<typeof verifyModuleSourceAssertion>>
  | Effect.Services<typeof gatewayNow>
> {
  const binding = yield* authenticateEdgeModule(input.apiKey, input.compositionRevision);
  const now = yield* gatewayNow;
  const currentDate = DateTime.toDateUtc(DateTime.makeUnsafe(now * 1000));
  const source = yield* verifyModuleSourceAssertion({
    assertion: input.channelClient,
    binding,
    currentDate,
    now,
    requestedCompositionRevision: input.compositionRevision,
  });
  const token = yield* admitStorefrontAccessToken(source, now);
  const { legalEntityId, trustedStorefrontId, trustedStorefrontResourceId: _registration, ...principal } = token;
  if (legalEntityId === undefined || trustedStorefrontId === undefined || legalEntityId !== input.legalEntityId) {
    return yield* delegationForbidden('legal_entity_scope_mismatch')();
  }
  return { legalEntityId, principal, trustedStorefrontId };
});
