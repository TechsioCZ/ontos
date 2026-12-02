import { PrincipalResolver } from '@app/core-runtime';
import type { PrincipalResolutionError } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import {
  ResolveStorefrontClientBindingApi,
  ResolveStorefrontClientBindingForbiddenProblemSchema,
} from '@app/storefront-registry-contracts/resolve-storefront-client-binding';
import { Context, Effect, Match, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { ShellInstalledModuleCatalog } from '../../modules/installed-module-catalog.ts';
import { GatewayIssuer } from '../gateway-issuer.ts';
import { API_KEY_REFERENCE_PREFIX, storefrontClientUnavailable } from './admission.ts';
import type { StorefrontClientPorts } from './admission.ts';
import type { StorefrontClientBinding } from './bindings.ts';
import { resolveStorefrontRegistryReleaseBase } from './registry-release-transport.ts';

const REGISTRY_AUDIENCE = 'storefront-registry';
const correlationRandom = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));
const isForbidden = Schema.is(ResolveStorefrontClientBindingForbiddenProblemSchema);

/** A Principal that has no current credential is no client: that is a fact, not an outage. */
const credentialFailure = (error: PrincipalResolutionError) =>
  Match.value(error).pipe(
    Match.tag('PrincipalResolverUnavailableError', (unavailable) =>
      Effect.fail(storefrontClientUnavailable(unavailable)),
    ),
    Match.orElse(() => Effect.succeed([])),
  );

/**
 * Asks Storefront Registry for the binding of one client Principal, as that Principal: an assertion of its own current
 * credential, for the one Read it holds the lookup workload of. Tenant and Principal are the assertion's, never a
 * request field, and nothing is cached. The Read reaches the approved Registry release through the owner release
 * relay (`FetchHttpClient.Fetch`) its caller provides.
 */
export const readRegistryBinding = Effect.fn('StorefrontClientRegistryBinding.read')(function* readRegistryBinding(
  identity: Parameters<StorefrontClientPorts['binding']>[0],
) {
  const [credential] = yield* (yield* PrincipalResolver)
    .resolveServicePrincipalApiKeys({ principalId: identity.principalId, tenantId: identity.tenantId })
    .pipe(Effect.catch(credentialFailure));
  if (credential === undefined) {
    return Option.none<StorefrontClientBinding>();
  }
  const { composition } = yield* (yield* ShellInstalledModuleCatalog).load.pipe(
    Effect.mapError(storefrontClientUnavailable),
  );
  const issued = yield* (yield* GatewayIssuer)
    .issue({
      audience: REGISTRY_AUDIENCE,
      compositionRevision: composition.revision,
      principal: {
        authBindingId: credential.authBindingId,
        authContextRef: `${API_KEY_REFERENCE_PREFIX}${credential.providerKeyId}`,
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        principalId: identity.principalId,
        tenantId: identity.tenantId,
      },
    })
    .pipe(Effect.mapError(storefrontClientUnavailable));
  const baseUrl = yield* resolveStorefrontRegistryReleaseBase(issued.apiBaseUrl).pipe(
    Effect.mapError(storefrontClientUnavailable),
  );
  const answer = yield* makeGovernedEffectBffClient(
    {
      api: ResolveStorefrontClientBindingApi,
      credential: Redacted.make(`Bearer ${issued.token}`),
      defaultApiPrefix: '/storefront-registry-api',
      requestCorrelation: yield* correlationRandom.uuidV4(),
    },
    { baseUrl: baseUrl.toString(), compositionRevision: issued.compositionRevision },
  ).pipe(
    Effect.flatMap((client) => client.resolveStorefrontClientBinding.execute({ payload: {} })),
    Effect.mapError((error) => (isForbidden(error) ? error : storefrontClientUnavailable(error))),
    // The owner refusing the Principal's own workload is a client that is not bound; any other failure is an outage.
    Effect.catchIf(isForbidden, () => Effect.succeed({ outcome: 'NOT_BOUND' as const })),
  );
  return yield* Match.value(answer).pipe(
    Match.discriminator('outcome')('BOUND', ({ sellingLegalEntityIds, storefrontAppId }) =>
      Effect.succeed(Option.some({ sellingLegalEntityIds, storefrontAppId })),
    ),
    Match.discriminator('outcome')('NOT_BOUND', () => Effect.succeed(Option.none<StorefrontClientBinding>())),
    Match.discriminator('outcome')('UNAVAILABLE', () => Effect.fail(storefrontClientUnavailable())),
    Match.exhaustive,
  );
});

/** The binding Registry holds for a client Principal, already bound to the layer that reaches Registry. */
export class StorefrontClientRegistryBinding extends Context.Service<
  StorefrontClientRegistryBinding,
  { readonly read: StorefrontClientPorts['binding'] }
>()('@app/shell-super-app/api/auth/storefront-client/registry-binding/StorefrontClientRegistryBinding') {}
