import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { Context, Effect } from 'effect';
import type { Option } from 'effect';

import { loadStorefrontClientBindings } from './bindings.ts';
import { StorefrontClientRefused } from './errors.ts';
import { StorefrontClientUnavailable } from './unavailable.ts';

/*
 * What makes a Storefront Client Current in Shell, asked at token issuance and again on every exchange that presents
 * a token. Application lifecycle and allowed Channels are not asked here: Storefront Registry owns them.
 */

export { StorefrontClientRefused } from './errors.ts';
export { StorefrontClientUnavailable } from './unavailable.ts';

export interface StorefrontClientIdentity {
  readonly principalId: string;
  readonly tenantId: string;
}

/** The Current facts the admission reads. */
export interface StorefrontClientPorts {
  readonly companyActive: (
    tenantId: string,
    legalEntityId: string,
  ) => Effect.Effect<boolean, StorefrontClientUnavailable>;
  /** The identity a still-usable managed API key authenticates. */
  readonly credential: (
    providerKeyId: string,
    now: number,
  ) => Effect.Effect<
    StorefrontClientIdentity & { readonly authBindingId: string },
    StorefrontClientRefused | StorefrontClientUnavailable
  >;
  readonly edgeModuleReadable: (tenantId: string) => Effect.Effect<boolean, StorefrontClientUnavailable>;
  /** Whether the Principal holds the storefront workload now, and whether it ever did. */
  readonly workload: (
    identity: StorefrontClientIdentity,
  ) => Effect.Effect<{ readonly active: boolean; readonly held: boolean }, StorefrontClientUnavailable>;
}

export interface CurrentStorefrontClient {
  readonly legalEntityId: string;
  readonly storefrontAppId: string;
}

export interface StorefrontClientAdmissionService {
  /**
   * True for a Principal that holds, or ever held, the storefront workload: its API key is accepted only by the token
   * endpoint. It does not depend on the removable binding configuration.
   */
  readonly isStorefrontClient: (
    identity: StorefrontClientIdentity,
  ) => Effect.Effect<boolean, StorefrontClientUnavailable>;
  readonly requireCurrent: (
    input: StorefrontClientIdentity & {
      readonly legalEntityId?: string | undefined;
      /** The Storefront a presented token already names. */
      readonly storefrontAppId?: string | undefined;
    },
  ) => Effect.Effect<CurrentStorefrontClient, StorefrontClientRefused | StorefrontClientUnavailable>;
  /** The credential and client recheck of a presented, already verified access token. */
  readonly requireCurrentAccessToken: (
    principal: TrustedPrincipalContext,
    now: number,
  ) => Effect.Effect<void, StorefrontClientRefused | StorefrontClientUnavailable>;
}

export class StorefrontClientAdmission extends Context.Service<
  StorefrontClientAdmission,
  StorefrontClientAdmissionService
>()('@app/shell-super-app/api/auth/storefront-client/admission/StorefrontClientAdmission') {}

/** The token endpoint writes this credential reference; admission of a presented token reads it back. */
export const API_KEY_REFERENCE_PREFIX = 'better-auth-api-key:';

export const storefrontClientRefused = (reason: StorefrontClientRefused['reason']) =>
  new StorefrontClientRefused({ reason });
export const storefrontClientUnavailable = (cause?: unknown) =>
  new StorefrontClientUnavailable(cause === undefined ? {} : { cause });

export const storefrontClientAdmissionOf = (ports: StorefrontClientPorts): StorefrontClientAdmissionService => {
  const requireCurrent: StorefrontClientAdmissionService['requireCurrent'] = Effect.fn(
    'StorefrontClientAdmission.requireCurrent',
  )(function* requireCurrentClient(input) {
    const bindings = yield* loadStorefrontClientBindings.pipe(Effect.mapError(storefrontClientUnavailable));
    const binding = bindings.find(
      (candidate) => candidate.principalId === input.principalId && candidate.tenantId === input.tenantId,
    );
    if (
      binding === undefined ||
      (input.storefrontAppId !== undefined && input.storefrontAppId !== binding.storefrontAppId)
    ) {
      return yield* storefrontClientRefused('unbound');
    }
    const [only, ...others] = binding.sellingLegalEntityIds;
    const legalEntityId = input.legalEntityId ?? (others.length === 0 ? only : undefined);
    if (legalEntityId === undefined) {
      return yield* storefrontClientRefused('company_required');
    }
    if (!binding.sellingLegalEntityIds.some((configured) => configured === legalEntityId)) {
      return yield* storefrontClientRefused('company_not_allowed');
    }
    if (!(yield* ports.workload(input)).active) {
      return yield* storefrontClientRefused('workload');
    }
    if (!(yield* ports.companyActive(input.tenantId, legalEntityId))) {
      return yield* storefrontClientRefused('company_inactive');
    }
    if (!(yield* ports.edgeModuleReadable(input.tenantId))) {
      return yield* storefrontClientRefused('module_state');
    }
    return { legalEntityId, storefrontAppId: binding.storefrontAppId };
  });

  return {
    isStorefrontClient: (identity) => ports.workload(identity).pipe(Effect.map(({ held }) => held)),
    requireCurrent,
    requireCurrentAccessToken: Effect.fn('StorefrontClientAdmission.requireCurrentAccessToken')(
      function* requireCurrentAccessToken(principal, now) {
        const reference = principal.authContextRef;
        if (principal.authMethod !== 'api_key' || reference?.startsWith(API_KEY_REFERENCE_PREFIX) !== true) {
          return yield* storefrontClientRefused('credential');
        }
        const identity = yield* ports.credential(reference.slice(API_KEY_REFERENCE_PREFIX.length), now);
        if (
          identity.principalId !== principal.principalId ||
          identity.tenantId !== principal.tenantId ||
          identity.authBindingId !== principal.authBindingId
        ) {
          return yield* storefrontClientRefused('credential');
        }
        if (principal.legalEntityId === undefined || principal.trustedStorefrontId === undefined) {
          return yield* storefrontClientRefused('unbound');
        }
        yield* requireCurrent({
          legalEntityId: principal.legalEntityId,
          principalId: principal.principalId,
          storefrontAppId: principal.trustedStorefrontId,
          tenantId: principal.tenantId,
        });
        return yield* Effect.void;
      },
    ),
  };
};

/** The admission where the composition may lack it: a caller without it must fail closed. */
export const optionalStorefrontClientAdmission: Effect.Effect<Option.Option<StorefrontClientAdmissionService>> =
  Effect.serviceOption(StorefrontClientAdmission);
