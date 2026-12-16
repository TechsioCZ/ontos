import { PrincipalResolver } from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { STOREFRONT_API_AUDIENCE } from '@app/shared-contracts';
import { DateTime, Effect, Redacted } from 'effect';

import { ShellInstalledModuleCatalog } from '../../modules/installed-module-catalog.ts';
import { ApiKeyService } from '../api-key-service.ts';
import { admitStorefrontAccessToken, verifyModuleSourceAssertion } from '../gateway-assertion-evidence.ts';
import { delegationForbidden, delegationUnavailable, GatewayDelegationError } from '../gateway-delegation-errors.ts';
import { loadGatewayModuleCredentialBindings } from '../gateway-delegation-policy.ts';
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
    return yield* new GatewayDelegationError({ code: 'authentication_required' });
  }
  const keys = yield* ApiKeyService;
  const verified = yield* keys.verify(rawKey).pipe(
    Effect.catchTags({
      ApiKeyCredentialInvalidError: (cause) =>
        Effect.fail(new GatewayDelegationError({ cause, code: 'authentication_required' })),
      ApiKeyProviderUnavailableError: (cause) => Effect.fail(delegationUnavailable(cause)),
      ApiKeyRateLimitedError: (cause) => Effect.fail(delegationUnavailable(cause)),
      ApiKeyStateInconsistentError: (cause) => Effect.fail(delegationUnavailable(cause)),
    }),
  );
  const bindings = yield* loadGatewayModuleCredentialBindings.pipe(Effect.mapError(delegationUnavailable));
  const binding = bindings.find((candidate) => candidate.providerKeyId === verified.providerKeyId);
  const installed = yield* (yield* ShellInstalledModuleCatalog).load.pipe(Effect.mapError(delegationUnavailable));
  const edge = installed.contracts.find((contract) => contract.deployment.appId === STOREFRONT_API_AUDIENCE);
  if (
    binding?.sourceAppId !== STOREFRONT_API_AUDIENCE ||
    binding.compositionRevision !== installed.composition.revision ||
    binding.compositionRevision !== compositionRevision ||
    edge?.deployment.buildMarker !== binding.sourceBuildMarker
  ) {
    return yield* delegationForbidden();
  }
  const caller = yield* (yield* PrincipalResolver)
    .resolveBetterAuthApiKey(verified.providerKeyId)
    .pipe(Effect.mapError(delegationForbidden));
  if (caller.principalKind !== 'service') {
    return yield* delegationForbidden();
  }
  // A storefront client's key is accepted only by the token endpoint, even if it was enrolled as a module credential.
  const storefrontClient = yield* (yield* StorefrontClientAdmission)
    .isStorefrontClient(caller)
    .pipe(Effect.mapError(delegationUnavailable));
  if (storefrontClient) {
    return yield* delegationForbidden();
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
> {
  const binding = yield* authenticateEdgeModule(input.apiKey, input.compositionRevision);
  const currentDate = DateTime.toDateUtc(yield* DateTime.now);
  const now = Math.floor(currentDate.getTime() / 1000);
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
    return yield* delegationForbidden();
  }
  return { legalEntityId, principal, trustedStorefrontId };
});
