import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { GatewayRefusalReasonSchema } from '@app/shared-contracts';
import type { GatewayAudienceSchema, GatewayRefusalReason } from '@app/shared-contracts';
import { Context, Effect, Option, Predicate, Schema } from 'effect';

import type { InstalledModuleCatalogUnavailableError } from '../modules/installed-module-catalog.ts';
import { GatewayDelegationPolicyUnavailable } from './gateway-delegation-policy-unavailable.ts';

/** A refused delegated issuance: the status class (`code`) and the stable step that refused it (`reason`). */
export class GatewayDelegationError extends Schema.TaggedError<GatewayDelegationError>()('GatewayDelegationError', {
  cause: Schema.optionalKey(Schema.Defect()),
  /**
   * `module_not_installed`: the module the call is for is not installed for the subject's tenant (absent there,
   * switched off or retired with the tenant).
   * Every other refusal (an unknown or retired module credential, another release, a subject not admitted) is
   * `forbidden`.
   */
  code: Schema.Literals([
    'authentication_required',
    'forbidden',
    'module_not_installed',
    'unavailable',
    'reload_required',
  ]),
  reason: GatewayRefusalReasonSchema,
}) {}

/** Local diagnostics only: never expose the failed session check or any subject data to the caller. */
export const SessionCheckSchema = Schema.Literals(['storefront', 'subject_binding', 'verifier_key', 'provider']);
export const SessionCheckObserver = Context.Reference<
  (audience: string, check: typeof SessionCheckSchema.Type) => Effect.Effect<void>
>('@app/shell-super-app/api/auth/gateway-delegation-errors/SessionCheckObserver', {
  defaultValue: () => () => Effect.void,
});

/** A step that could not answer: the caller may retry. */
export const delegationUnavailable =
  (reason: GatewayRefusalReason) =>
  (cause?: unknown): GatewayDelegationError =>
    new GatewayDelegationError({ cause, code: 'unavailable', reason });

/** The bindings could not be derived: the enrolment or the installed release could not be read. */
export const bindingsUnavailable = (
  cause: GatewayDelegationPolicyUnavailable | InstalledModuleCatalogUnavailableError,
) =>
  Schema.is(GatewayDelegationPolicyUnavailable)(cause)
    ? delegationUnavailable('module_enrolment_unavailable')(cause)
    : delegationUnavailable('installed_release_unavailable')(cause);

/**
 * A step that answered no. A principal resolver that could not answer is unavailable, never a refusal; it then reports
 * `whenUnavailable`.
 */
export const delegationForbidden =
  (reason: GatewayRefusalReason, whenUnavailable: GatewayRefusalReason = 'caller_principal_unavailable') =>
  (cause?: unknown): GatewayDelegationError =>
    Predicate.isTagged(cause, 'PrincipalResolverUnavailableError')
      ? new GatewayDelegationError({ cause, code: 'unavailable', reason: whenUnavailable })
      : new GatewayDelegationError({ cause, code: 'forbidden', reason });

/** What the issuer has learned about a call when one of its steps refuses it. */
export interface RefusalContext {
  readonly callerAppId?: typeof GatewayAudienceSchema.Type;
  readonly tenantId?: typeof TenantIdSchema.Type;
}

/** The subject's tenant as a refusal names it; an id that is not a tenant id names none. */
export const refusalTenant = (tenantId: string): RefusalContext =>
  Option.match(Schema.decodeUnknownOption(TenantIdSchema)(tenantId), {
    onNone: () => ({}),
    onSome: (tenant) => ({ tenantId: tenant }),
  });

/** One refused issuance as its warning line names it. */
export interface DelegationRefusal {
  readonly audience: string;
  readonly context: RefusalContext;
  /** The class of an issuer failure's cause chain, never its message. */
  readonly failureCause?: string;
  readonly reason: GatewayRefusalReason;
  readonly status: string;
}

/**
 * The one warning line a refused delegated issuance writes: the stable reason code and the identifiers that are not
 * secret (calling module, the subject's tenant, audience), never a key, token or subject.
 */
export const logDelegationRefusal = (refusal: DelegationRefusal) =>
  Effect.logWarning('gateway delegation refused').pipe(
    Effect.annotateLogs({
      audience: refusal.audience,
      callerAppId: refusal.context.callerAppId ?? 'unknown',
      failureCause: refusal.failureCause ?? 'none',
      reason: refusal.reason,
      status: refusal.status,
      subjectTenant: refusal.context.tenantId ?? 'unknown',
    }),
  );
