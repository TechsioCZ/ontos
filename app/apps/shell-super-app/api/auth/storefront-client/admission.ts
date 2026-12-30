import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { Clock, Context, Effect, Option, Result } from 'effect';

import type { StorefrontClientBinding } from './bindings.ts';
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
  /** The binding Storefront Registry holds for the client Principal: its Storefront and Selling Legal Entities. */
  readonly binding: (
    identity: StorefrontClientIdentity,
  ) => Effect.Effect<Option.Option<StorefrontClientBinding>, StorefrontClientUnavailable>;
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
  /**
   * Whether a client acting for this company holds the storefront workload now. It is the registration Core reads for
   * the same Principal and company when it resolves the exchange's scope, so one exchange reads it once.
   */
  readonly workloadActive: (
    identity: StorefrontClientIdentity,
    legalEntityId: string,
  ) => Effect.Effect<boolean, StorefrontClientUnavailable>;
}

export interface CurrentStorefrontClient {
  readonly legalEntityId: string;
  readonly storefrontAppId: string;
  readonly storefrontApplicationId: string;
}

export interface StorefrontClientAdmissionService {
  /** Admit the first candidate bound to this Storefront, using one fresh Registry answer for identity and company. */
  readonly admitStorefrontClient: (input: {
    readonly candidates: readonly string[];
    readonly legalEntityId: string;
    readonly storefrontAppId: string;
    readonly tenantId: string;
  }) => Effect.Effect<Option.Option<string>, StorefrontClientRefused | StorefrontClientUnavailable>;
  /**
   * True for a Principal that holds, or ever held, the storefront workload: its API key is accepted only by the token
   * endpoint. It does not depend on the binding Storefront Registry holds.
   */
  readonly isStorefrontClient: (
    identity: StorefrontClientIdentity,
  ) => Effect.Effect<boolean, StorefrontClientUnavailable>;
  readonly requireCurrent: (
    input: StorefrontClientIdentity & {
      readonly legalEntityId?: string | undefined;
      /** The Storefront a presented token already names, with the registration it names. */
      readonly storefrontAppId?: string | undefined;
      readonly storefrontApplicationId?: string | undefined;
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

/**
 * Which exchanges share one storefront client's binding read, and for how long. The edge presents one storefront token
 * in several exchanges per request (the Registry gate, then the owners it serves), and each asks Storefront Registry
 * for the same client binding.
 *
 * - Within one storefront request (`storefrontRequestShare`): read once for the request's exchanges. The edge names the
 *   read-only requests of one client together for five seconds, so those share one read.
 * - A read-only storefront search (`storefrontSearchReadShare`): read once per calling credential and client for five
 *   seconds across requests, so a revoked binding may keep serving searches up to five seconds (owner ruling).
 *
 * Only a bound client is kept: a failed read, or a client Registry holds no binding for, is asked again by the next
 * exchange, so a client bound again is served at once. Every other exchange reads the binding itself.
 */
export interface StorefrontBindingShare {
  readonly key: string;
  readonly ttlMillis: number;
}

export const StorefrontAdmissionRequest = Context.Reference<Option.Option<StorefrontBindingShare>>(
  '@app/shell-super-app/api/auth/storefront-client/admission/StorefrontAdmissionRequest',
  { defaultValue: () => Option.none() },
);

/** One storefront request outlives no edge route deadline; a binding answer is shared no longer than that. */
const REQUEST_BINDING_TTL_MILLIS = 15_000;
/** How long a read-only storefront search keeps serving on a binding read another search made. */
const SEARCH_READ_BINDING_TTL_MILLIS = 5000;
const REQUEST_BINDING_SWEEP_SIZE = 512;

/** The exchanges of one storefront request of one verified calling credential. */
export const storefrontRequestShare = (callerKeyId: string, storefrontRequest: string): StorefrontBindingShare => ({
  key: `request\u0000${callerKeyId}\u0000${storefrontRequest}`,
  ttlMillis: REQUEST_BINDING_TTL_MILLIS,
});

/** Every read-only storefront search exchange of one verified calling credential. */
export const storefrontSearchReadShare = (callerKeyId: string): StorefrontBindingShare => ({
  key: `search\u0000${callerKeyId}`,
  ttlMillis: SEARCH_READ_BINDING_TTL_MILLIS,
});

export const storefrontClientAdmissionOf = (ports: StorefrontClientPorts): StorefrontClientAdmissionService => {
  type BindingRead = ReturnType<StorefrontClientPorts['binding']>;
  const requestBindings = new Map<string, { readonly expiresAt: number; readonly read: BindingRead }>();
  /**
   * The binding of one client within one share (`StorefrontBindingShare`): the first exchange reads it, the share's
   * other exchanges (also concurrent ones) receive that same answer until it expires. A failed read or an unbound client
   * is never shared beyond the exchanges already waiting on it, and no answer is shared with another share or calling credential.
   */
  const bindingOfRequest = Effect.fn('StorefrontClientAdmission.bindingOfRequest')(function* bindingOfRequest(
    identity: StorefrontClientIdentity,
  ) {
    const share = Option.getOrUndefined(yield* StorefrontAdmissionRequest);
    if (share === undefined) {
      return yield* ports.binding(identity);
    }
    const now = yield* Clock.currentTimeMillis;
    const key = [share.key, identity.tenantId, identity.principalId].join('\u0000');
    const held = requestBindings.get(key);
    if (held !== undefined && held.expiresAt > now) {
      return yield* held.read;
    }
    if (requestBindings.size >= REQUEST_BINDING_SWEEP_SIZE) {
      for (const [heldKey, entry] of requestBindings) {
        if (entry.expiresAt <= now) {
          requestBindings.delete(heldKey);
        }
      }
    }
    const forget = Effect.sync(() => requestBindings.delete(key));
    const read = yield* Effect.cached(
      ports.binding(identity).pipe(
        Effect.tap((bound) => (Option.isNone(bound) ? forget : Effect.void)),
        Effect.tapError(() => forget),
      ),
    );
    requestBindings.set(key, { expiresAt: now + share.ttlMillis, read });
    return yield* read;
  });
  const admitBinding = Effect.fn('StorefrontClientAdmission.admitBinding')(function* admitBinding(
    input: Parameters<StorefrontClientAdmissionService['requireCurrent']>[0],
    bound: Option.Option<StorefrontClientBinding>,
  ) {
    if (
      Option.isNone(bound) ||
      (input.storefrontAppId !== undefined && input.storefrontAppId !== bound.value.storefrontAppId) ||
      (input.storefrontApplicationId !== undefined &&
        input.storefrontApplicationId !== bound.value.storefrontApplicationId)
    ) {
      return yield* storefrontClientRefused('unbound');
    }
    const binding = bound.value;
    const [only, ...others] = binding.sellingLegalEntityIds;
    const legalEntityId = input.legalEntityId ?? (others.length === 0 ? only : undefined);
    if (legalEntityId === undefined) {
      return yield* storefrontClientRefused('company_required');
    }
    if (!binding.sellingLegalEntityIds.some((configured) => configured === legalEntityId)) {
      return yield* storefrontClientRefused('company_not_allowed');
    }
    // Three independent facts: they are read at once and judged in order, so the client is refused for the same reason
    // as when they were read one after another.
    const [workloadActive, companyActive, edgeModuleReadable] = yield* Effect.all(
      [
        Effect.exit(ports.workloadActive(input, legalEntityId)),
        Effect.exit(ports.companyActive(input.tenantId, legalEntityId)),
        Effect.exit(ports.edgeModuleReadable(input.tenantId)),
      ],
      { concurrency: 3 },
    );
    if (!(yield* workloadActive)) {
      return yield* storefrontClientRefused('workload');
    }
    if (!(yield* companyActive)) {
      return yield* storefrontClientRefused('company_inactive');
    }
    if (!(yield* edgeModuleReadable)) {
      return yield* storefrontClientRefused('module_state');
    }
    const { storefrontAppId, storefrontApplicationId } = binding;
    return { legalEntityId, storefrontAppId, storefrontApplicationId };
  });

  const requireCurrent: StorefrontClientAdmissionService['requireCurrent'] = (input) =>
    bindingOfRequest(input).pipe(Effect.flatMap((bound) => admitBinding(input, bound)));

  return {
    admitStorefrontClient: Effect.fn('StorefrontClientAdmission.admitStorefrontClient')(
      function* admitStorefrontClient(input) {
        // One candidate that cannot be read is not the client; it fails the lookup only when no other candidate matched.
        interface Search {
          readonly client?: { readonly binding: StorefrontClientBinding; readonly principalId: string };
          readonly unreadable?: StorefrontClientUnavailable;
        }
        const found = yield* Effect.reduce(
          input.candidates,
          (): Search => ({}),
          (search, principalId) =>
            search.client === undefined
              ? Effect.result(ports.binding({ principalId, tenantId: input.tenantId })).pipe(
                  Effect.map((read): Search => {
                    if (Result.isFailure(read)) {
                      return { ...search, unreadable: search.unreadable ?? read.failure };
                    }
                    return Option.isSome(read.success) && read.success.value.storefrontAppId === input.storefrontAppId
                      ? { client: { binding: read.success.value, principalId } }
                      : search;
                  }),
                )
              : Effect.succeed(search),
        );
        if (found.client !== undefined) {
          const { binding, principalId } = found.client;
          yield* admitBinding(
            {
              legalEntityId: input.legalEntityId,
              principalId,
              storefrontAppId: input.storefrontAppId,
              tenantId: input.tenantId,
            },
            Option.some(binding),
          );
          return Option.some(principalId);
        }
        return found.unreadable === undefined ? Option.none() : yield* found.unreadable;
      },
    ),
    isStorefrontClient: (identity) => ports.workload(identity).pipe(Effect.map(({ held }) => held)),
    requireCurrent,
    requireCurrentAccessToken: Effect.fn('StorefrontClientAdmission.requireCurrentAccessToken')(
      function* requireCurrentAccessToken(principal, now) {
        const reference = principal.authContextRef;
        if (principal.authMethod !== 'api_key' || reference?.startsWith(API_KEY_REFERENCE_PREFIX) !== true) {
          return yield* storefrontClientRefused('credential');
        }
        const { legalEntityId, trustedStorefrontId, trustedStorefrontResourceId } = principal;
        const bound =
          legalEntityId === undefined || trustedStorefrontId === undefined || trustedStorefrontResourceId === undefined
            ? storefrontClientRefused('unbound')
            : requireCurrent({
                legalEntityId,
                principalId: principal.principalId,
                storefrontAppId: trustedStorefrontId,
                storefrontApplicationId: trustedStorefrontResourceId,
                tenantId: principal.tenantId,
              });
        // The credential and the client are independent facts: read at once, the credential judged first.
        const [credential, client] = yield* Effect.all(
          [Effect.exit(ports.credential(reference.slice(API_KEY_REFERENCE_PREFIX.length), now)), Effect.exit(bound)],
          { concurrency: 2 },
        );
        const identity = yield* credential;
        if (
          identity.principalId !== principal.principalId ||
          identity.tenantId !== principal.tenantId ||
          identity.authBindingId !== principal.authBindingId
        ) {
          return yield* storefrontClientRefused('credential');
        }
        yield* client;
        return yield* Effect.void;
      },
    ),
  };
};

/** The admission where the composition may lack it: a caller without it must fail closed. */
export const optionalStorefrontClientAdmission: Effect.Effect<Option.Option<StorefrontClientAdmissionService>> =
  Effect.serviceOption(StorefrontClientAdmission);
