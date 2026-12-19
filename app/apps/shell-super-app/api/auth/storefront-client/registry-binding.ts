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
import type { StorefrontClientPorts, StorefrontClientUnavailable } from './admission.ts';
import type { StorefrontClientBinding } from './bindings.ts';
import { StorefrontRegistryBindingRefused } from './registry-binding-refused.ts';
import { resolveStorefrontRegistryReleaseBase } from './registry-release-transport.ts';

const REGISTRY_AUDIENCE = 'storefront-registry';
const correlationRandom = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));
const isForbidden = Schema.is(ResolveStorefrontClientBindingForbiddenProblemSchema);

/**
 * A Principal that has no current credential is no client: that is a fact, not an outage. A credential lookup that is
 * ambiguous is corrupt data, and an unreadable one an outage: neither says the client is absent.
 */
const credentialFailure = (error: PrincipalResolutionError) =>
  Match.value(error).pipe(
    Match.tag('PrincipalResolverUnavailableError', 'PrincipalBindingAmbiguousError', (unavailable) =>
      unavailable.pipe(storefrontClientUnavailable, Effect.fail),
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
    // The owner refusing the Principal's own workload is told apart from an outage; any other failure is an outage.
    Effect.mapError((error) =>
      isForbidden(error) ? new StorefrontRegistryBindingRefused({}) : storefrontClientUnavailable(error),
    ),
  );
  return yield* Match.value(answer).pipe(
    Match.discriminator('outcome')('BOUND', ({ sellingLegalEntityIds, storefrontAppId, storefrontApplicationId }) =>
      Effect.succeed(Option.some({ sellingLegalEntityIds, storefrontAppId, storefrontApplicationId })),
    ),
    Match.discriminator('outcome')('NOT_BOUND', () => Effect.succeed(Option.none<StorefrontClientBinding>())),
    Match.discriminator('outcome')('UNAVAILABLE', () => Effect.fail(storefrontClientUnavailable())),
    Match.exhaustive,
  );
});

/**
 * A refused Read is an unbound client only for a Principal that does not actively hold the storefront-client
 * workload. One that does is bound in Core, so the refusal is a misconfigured Registry grant, workload or composition:
 * that is reported as unavailable, with a record of its own that carries no secret, never as an unauthorized client.
 */
export const registryBindingOf = (input: {
  readonly read: (
    identity: Parameters<StorefrontClientPorts['binding']>[0],
  ) => Effect.Effect<
    Option.Option<StorefrontClientBinding>,
    StorefrontRegistryBindingRefused | StorefrontClientUnavailable
  >;
  readonly workload: StorefrontClientPorts['workload'];
}): StorefrontClientPorts['binding'] =>
  Effect.fn('StorefrontClientRegistryBinding.classify')(function* classify(identity) {
    return yield* input
      .read(identity)
      .pipe(
        Effect.catchTag('StorefrontRegistryBindingRefused', () =>
          input
            .workload(identity)
            .pipe(
              Effect.flatMap(({ active }) =>
                active
                  ? Effect.annotateLogs(
                      Effect.logError(
                        'Storefront Registry refused the binding Read of a client that holds its workload',
                      ),
                      { failure: 'StorefrontClientRegistryMisconfigured' },
                    ).pipe(Effect.andThen(Effect.fail(storefrontClientUnavailable())))
                  : Effect.succeed(Option.none<StorefrontClientBinding>()),
              ),
            ),
        ),
      );
  });

/** The binding Registry holds for a client Principal, already bound to the layer that reaches Registry. */
export class StorefrontClientRegistryBinding extends Context.Service<
  StorefrontClientRegistryBinding,
  { readonly read: Parameters<typeof registryBindingOf>[0]['read'] }
>()('@app/shell-super-app/api/auth/storefront-client/registry-binding/StorefrontClientRegistryBinding') {}
