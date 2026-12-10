import { Result, Schema } from 'effect';

import type { PrincipalKind, PrincipalStatus } from '../../db/schema.ts';
import type { WorkloadBindingStatus } from './store.ts';

/*
 * Operator enrollment of one Storefront Client's workload bindings (#1417): every decision, without I/O.
 *
 * A Storefront Client is one `service` Principal of one Tenant. It runs the storefront workload, reads its own
 * binding at Storefront Registry through the lookup workload and, when its storefront signs customers in, reads their
 * Principal Auth Binding as an identity provider. Holding the storefront workload, even revoked, makes the
 * Principal's keys usable by the token endpoint alone, for good: so the same Principal never runs another workload, and a Principal that already has an API key is not made a client, whatever
 * else it serves. A revoked binding is final: binding the client again is a new binding the operator has to ask for,
 * never what a repeated run does, and only with every earlier key revoked, so no old secret obtains tokens again. `storefront-client-enrollment-store.ts` reads the facts and writes the decision.
 */

/** The workload that makes a Principal a Storefront Client. */
const STOREFRONT_CLIENT_WORKLOAD = 'commerce.storefront-client';
/** The workload with which a client reads its own binding at Storefront Registry before a token exists. */
const STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD = 'commerce.storefront-registry.storefront-client';
/** The workload a client of signed-in customers also holds. */
const STOREFRONT_IDENTITY_PROVIDER_WORKLOAD = 'core.identity-provider';
export const StorefrontClientEnrollmentWorkloadSchema = Schema.Literals([
  STOREFRONT_CLIENT_WORKLOAD,
  STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD,
  STOREFRONT_IDENTITY_PROVIDER_WORKLOAD,
]);
export type StorefrontClientEnrollmentWorkload = typeof StorefrontClientEnrollmentWorkloadSchema.Type;
const isEnrollmentWorkload = Schema.is(StorefrontClientEnrollmentWorkloadSchema);

export interface StorefrontClientWorkloadBinding {
  readonly bindingId: string;
  readonly status: WorkloadBindingStatus;
  readonly workloadKey: string;
}

/** What Core holds about the named Principal in the named Tenant now. */
export interface StorefrontClientFacts {
  readonly bindings: readonly StorefrontClientWorkloadBinding[];
  /** Whether the Principal has an API key that was not revoked. */
  readonly hasApiKey: boolean;
  readonly principal: { readonly kind: PrincipalKind; readonly status: PrincipalStatus } | null;
  readonly tenantStatus: string | null;
}

export const StorefrontClientRefusalCodeSchema = Schema.Literals([
  'conflicting_workload',
  'not_a_storefront_client',
  'principal_has_api_key',
  'principal_not_active',
  'principal_not_service',
  'principal_unknown',
  'revoked_binding_not_confirmed',
  'tenant_not_active',
]);
export type StorefrontClientRefusalCode = typeof StorefrontClientRefusalCodeSchema.Type;

export interface StorefrontClientRefusal {
  readonly code: StorefrontClientRefusalCode;
  readonly detail: string;
}

const refusal = (code: StorefrontClientRefusalCode, detail: string): StorefrontClientRefusal => ({ code, detail });

const refuseWhen = (failed: boolean, code: StorefrontClientRefusalCode, detail: string) =>
  failed ? [refusal(code, detail)] : [];

const principalRefusals = ({ principal }: StorefrontClientFacts): readonly StorefrontClientRefusal[] => {
  if (principal === null) {
    return [refusal('principal_unknown', 'The Tenant has no such Principal')];
  }
  return refuseWhen(
    principal.kind !== 'service',
    'principal_not_service',
    `A Storefront Client is a service Principal; this one is of kind ${principal.kind}`,
  );
};

/** The workload keys of the Principal's bindings in one status. */
export const workloadKeysWithStatus = (
  facts: Pick<StorefrontClientFacts, 'bindings'>,
  wanted: WorkloadBindingStatus,
): ReadonlySet<string> =>
  new Set(facts.bindings.flatMap(({ status, workloadKey }) => (status === wanted ? [workloadKey] : [])));

/** The workloads a registration binds now; none when the client already holds every one asked for. */
export const decideStorefrontClientRegistration = (
  request: { readonly identityProvider: boolean; readonly rebindRevoked: boolean },
  facts: StorefrontClientFacts,
): Result.Result<readonly StorefrontClientEnrollmentWorkload[], readonly StorefrontClientRefusal[]> => {
  const active = workloadKeysWithStatus(facts, 'active');
  const requested: readonly StorefrontClientEnrollmentWorkload[] = request.identityProvider
    ? StorefrontClientEnrollmentWorkloadSchema.literals
    : [STOREFRONT_CLIENT_WORKLOAD, STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD];
  const missing = requested.filter((workloadKey) => !active.has(workloadKey));
  const neverClient = !facts.bindings.some(({ workloadKey }) => workloadKey === STOREFRONT_CLIENT_WORKLOAD);
  // Before it ever was a client, a Principal's identity provider workload serves something else.
  const others = [...active].filter((workloadKey) => neverClient || !isEnrollmentWorkload(workloadKey));
  const ended = workloadKeysWithStatus(facts, 'revoked');
  const revoked = missing.filter((workloadKey) => ended.has(workloadKey));
  const refusals = [
    ...refuseWhen(facts.tenantStatus !== 'active', 'tenant_not_active', 'The Tenant is not active'),
    ...principalRefusals(facts),
    ...refuseWhen(
      facts.principal !== null && facts.principal.status !== 'active',
      'principal_not_active',
      'The Principal is not active',
    ),
    ...refuseWhen(
      others.length > 0,
      'conflicting_workload',
      `The Principal already runs another workload: ${others.toSorted().join(', ')}. Use a Principal of its own`,
    ),
    ...refuseWhen(
      missing.includes(STOREFRONT_CLIENT_WORKLOAD) && facts.hasApiKey,
      'principal_has_api_key',
      neverClient
        ? 'The Principal already has an API key, which would become token-only for good. Use a new Principal and issue its key after registration'
        : 'The revoked client still has an API key, which would obtain tokens again. Revoke every key and issue a new one after registration',
    ),
    ...refuseWhen(
      !request.rebindRevoked && revoked.length > 0,
      'revoked_binding_not_confirmed',
      `Revoked before: ${revoked.join(', ')}. Confirm with --rebind-revoked`,
    ),
  ];
  return refusals.length === 0 ? Result.succeed(missing) : Result.fail(refusals);
};

export interface StorefrontClientRevokedBinding {
  readonly bindingId: string;
  readonly workloadKey: StorefrontClientEnrollmentWorkload;
}

/**
 * The bindings a revocation ends: both storefront workloads. It asks neither an active Principal nor an active Tenant,
 * so a suspended client can be ended, but it ends nothing of a Principal that never was a Storefront Client.
 */
export const decideStorefrontClientRevocation = (
  facts: StorefrontClientFacts,
): Result.Result<readonly StorefrontClientRevokedBinding[], readonly StorefrontClientRefusal[]> => {
  const refusals = principalRefusals(facts);
  if (refusals.length > 0) {
    return Result.fail(refusals);
  }
  if (!facts.bindings.some(({ workloadKey }) => workloadKey === STOREFRONT_CLIENT_WORKLOAD)) {
    return Result.fail([
      refusal('not_a_storefront_client', 'The Principal never held the storefront workload; nothing is revoked'),
    ]);
  }
  return Result.succeed(
    facts.bindings
      .flatMap(({ bindingId, status, workloadKey }) =>
        status === 'active' && isEnrollmentWorkload(workloadKey) ? [{ bindingId, workloadKey }] : [],
      )
      .toSorted((left, right) => left.workloadKey.localeCompare(right.workloadKey)),
  );
};
