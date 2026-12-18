import type {
  ActionHandlerContext,
  DomainEventContractMap,
  OperationalScope,
  OwnerAccessFacts,
  TrustedPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  readVerifiedGatewayActor,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Schema } from 'effect';
import type {
  AccessDeniedAuditEvidence,
  AccessAuditEvidence,
  CounterpartyAccessGrant,
  CounterpartyPermissionScope,
  CounterpartyRef,
  PrincipalRef,
} from '../../shared/domain/access-contract.ts';
import { CounterpartyAccessContractViolation } from '../../shared/domain/access-port.ts';
import { permissionAllowsScope, permissionDescriptor } from '../../shared/domain/permission-catalog.ts';
import type { CounterpartyPermissionCode } from '../../shared/domain/permission-catalog.ts';
import type { CounterpartyAccessInvitationRef } from '../../shared/resources/counterparty-access-invitation.ts';
import { counterpartyOwnerFacts } from './owner-access-facts.ts';

export const principalRefFromContext = (context: TrustedPrincipalContext): PrincipalRef => ({
  principalId: context.principalId,
  tenantId: context.tenantId,
});

/** The grant facts every grant, bootstrap and revoke event carries. */
export const accessGrantEventFields = (grant: CounterpartyAccessGrant) => ({
  catalogVersion: grant.catalogVersion,
  counterpartyRef: grant.counterpartyRef,
  grantRef: grant.grantRef,
  permission: grant.permission,
  recipient: grant.recipient,
  revision: grant.revision,
  scope: grant.scope,
});

/** The grant subject of an access event, which the owner's own grant row identifies. */
export const accessGrantEventSubject = (grant: CounterpartyAccessGrant) => ({
  producerModuleKey: grant.grantRef.moduleId,
  subjectModuleKey: grant.grantRef.moduleId,
  subjectResourceId: grant.grantRef.resourceId,
  subjectResourceType: grant.grantRef.resourceType,
});

/**
 * Who issues a Counterparty permission. A customer delegates only what the catalogue marks
 * customer-delegable; the seller's own staff issue what it marks internally grantable (the
 * address book, price group, payment terms, purchase limit and approval hierarchy management
 * no customer may hand out).
 */
export const AccessGrantorSchema = Schema.Literals(['customer', 'seller_staff']);
export type AccessGrantor = typeof AccessGrantorSchema.Type;

/**
 * The seller's staff member acting as itself: a Shell staff sign-in or that person's own API key,
 * with no Storefront, no impersonation, no relaying module and no workload in between. Any request
 * a Storefront or another module carries for a customer is the customer's.
 */
export const accessGrantorOf = (context: TrustedPrincipalContext): AccessGrantor =>
  context.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID &&
  context.trustedStorefrontId === undefined &&
  context.impersonatedByPrincipalId === undefined &&
  readVerifiedGatewayActor(context) === undefined &&
  readVerifiedGatewayWorkload(context) === undefined
    ? 'seller_staff'
    : 'customer';

export const requireAccessLegalEntity = (
  scope: OperationalScope,
): Effect.Effect<string, CounterpartyAccessContractViolation> =>
  scope.legalEntityId === undefined
    ? Effect.fail(
        new CounterpartyAccessContractViolation({
          code: 'administrative_scope_exceeded',
          reason: 'Counterparty Commerce Access requires a trusted Legal Entity scope',
        }),
      )
    : Effect.succeed(scope.legalEntityId);

export const requireAccessScope = (input: {
  readonly counterpartyRef: CounterpartyRef;
  readonly grantor: AccessGrantor;
  readonly permission: CounterpartyPermissionCode;
  readonly principalRefs: readonly PrincipalRef[];
  readonly reason?: string | undefined;
  readonly scope: CounterpartyPermissionScope;
  readonly tenantId: string;
}): Effect.Effect<void, CounterpartyAccessContractViolation> => {
  if (input.counterpartyRef.tenantId !== input.tenantId) {
    return Effect.fail(
      new CounterpartyAccessContractViolation({
        code: 'counterparty_scope_mismatch',
        reason: 'The Counterparty must belong to the trusted Tenant',
      }),
    );
  }
  if (input.principalRefs.some(({ tenantId }) => tenantId !== input.tenantId)) {
    return Effect.fail(
      new CounterpartyAccessContractViolation({
        code: 'principal_scope_mismatch',
        reason: 'Every Principal must belong to the trusted Tenant',
      }),
    );
  }
  const metadata = permissionDescriptor(input.permission);
  if (input.grantor === 'customer' ? !metadata.customerDelegable : !metadata.internalGrantable) {
    return Effect.fail(
      new CounterpartyAccessContractViolation({
        code: 'permission_not_delegable',
        reason:
          input.grantor === 'customer'
            ? 'The requested permission is not customer-delegable'
            : 'The requested permission is not internally grantable',
      }),
    );
  }
  if (!permissionAllowsScope(input.permission, input.scope.kind)) {
    return Effect.fail(
      new CounterpartyAccessContractViolation({
        code: 'permission_scope_not_allowed',
        reason: 'The requested permission does not support this scope',
      }),
    );
  }
  if (metadata.reasonRequired && input.reason === undefined) {
    return Effect.fail(
      new CounterpartyAccessContractViolation({
        code: 'reason_required',
        reason: 'This permission change requires a reason',
      }),
    );
  }
  return Effect.void;
};

/**
 * The counterparty-access owner rule target: the counterparty whose own access-administration grant
 * the overlay checks, storefront-scoped when the change is (O67-Q1, O70).
 */
export const accessManagementOwnerFacts = (payload: {
  readonly counterpartyRef: CounterpartyRef;
  readonly scope: CounterpartyPermissionScope;
}): OwnerAccessFacts =>
  counterpartyOwnerFacts(
    payload.counterpartyRef.resourceId,
    payload.scope.kind === 'storefront' ? payload.scope.storefrontKey : undefined,
  );

export const auditEvidence = (input: {
  readonly actor: PrincipalRef;
  readonly claimAttestationReference?: string | undefined;
  readonly counterpartyRef: CounterpartyRef;
  readonly invitationRef?: CounterpartyAccessInvitationRef | undefined;
  readonly outcome: string;
  readonly permission?: CounterpartyPermissionCode;
  readonly permissions?: readonly CounterpartyPermissionCode[];
  readonly reason?: string | undefined;
  readonly scope: CounterpartyPermissionScope;
  readonly target?: PrincipalRef | undefined;
}): AccessAuditEvidence => {
  let evidence: AccessAuditEvidence = {
    actorPrincipalId: input.actor.principalId,
    counterpartyId: input.counterpartyRef.resourceId,
    outcome: input.outcome,
    scopeKind: input.scope.kind,
  };
  if (input.claimAttestationReference !== undefined) {
    evidence = { ...evidence, claimAttestationReference: input.claimAttestationReference };
  }
  if (input.invitationRef !== undefined) {
    evidence = { ...evidence, invitationId: input.invitationRef.resourceId };
  }
  if (input.permission !== undefined) {
    evidence = { ...evidence, permission: input.permission };
  }
  if (input.permissions !== undefined) {
    evidence = { ...evidence, permissions: input.permissions };
  }
  if (input.reason !== undefined) {
    evidence = { ...evidence, reason: input.reason };
  }
  if (input.scope.kind === 'storefront') {
    evidence = { ...evidence, storefrontKey: input.scope.storefrontKey };
  }
  if (input.target !== undefined) {
    evidence = { ...evidence, targetPrincipalId: input.target.principalId };
  }
  return evidence;
};

/**
 * Build the minimal denial evidence shared by access-management Actions. The extractor is called
 * before Core authorization and therefore may only use decoded payload plus trusted scope. It
 * deliberately records recipient identity or delivery method, never a delivery reference or
 * invitation proof.
 */
export const deniedAccessAuditEvidence = (input: {
  readonly actor: PrincipalRef;
  readonly counterpartyRef: CounterpartyRef;
  readonly invitationId?: string | undefined;
  readonly operation: AccessDeniedAuditEvidence['operation'];
  readonly permission?: CounterpartyPermissionCode;
  readonly recipient:
    | Readonly<{ readonly kind: 'principal'; readonly principalId: string }>
    | Readonly<{ readonly invitationId: string; readonly kind: 'invitation' }>
    | Readonly<{
        readonly deliveryMethod: 'VERIFIED_CONTACT_POINT' | 'APPROVED_RECIPIENT_DISCOVERY';
        readonly kind: 'delivery';
      }>;
  readonly requestedPermissions?: readonly CounterpartyPermissionCode[];
  readonly requestedScope: CounterpartyPermissionScope;
}): AccessDeniedAuditEvidence => {
  let evidence: AccessDeniedAuditEvidence = {
    actorPrincipalId: input.actor.principalId,
    counterpartyId: input.counterpartyRef.resourceId,
    operation: input.operation,
    recipient: input.recipient,
    requestedScope: input.requestedScope,
  };
  if (input.invitationId !== undefined) {
    evidence = { ...evidence, invitationId: input.invitationId };
  }
  if (input.permission !== undefined) {
    evidence = { ...evidence, permission: input.permission };
  }
  if (input.requestedPermissions !== undefined) {
    evidence = { ...evidence, requestedPermissions: input.requestedPermissions };
  }
  return evidence;
};

export const recordAccessRead = <Events extends DomainEventContractMap, Services>(
  context: ActionHandlerContext<Events, Services>,
  counterpartyRef: CounterpartyRef,
  purpose: string,
) =>
  context.recordDataAccess({
    accessKind: 'read',
    queryHash: `${purpose}:${counterpartyRef.resourceId}`,
    resultCount: 1,
    servingModuleKey: 'commerce.customer-context',
    targetModuleKey: counterpartyRef.moduleId,
    targetResourceId: counterpartyRef.resourceId,
    targetResourceType: counterpartyRef.resourceType,
  });
