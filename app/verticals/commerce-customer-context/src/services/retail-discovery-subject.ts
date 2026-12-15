import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { IssueStorefrontDiscoveryProofRequest } from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof';
import { Effect, Option } from 'effect';
import { restrictionsAdmitMarket } from '../api/customer-purchasing-context.read.ts';
import { readCurrentMarketSubjectRestrictionsFromServices } from '../api/market-subject-restrictions-current.read.ts';
import { profilePersistenceServicesForTransaction } from '../persistence/profile-persistence.ts';
import type { ProfileScopedRoutineInvoker } from '../persistence/profile-persistence.ts';
import { readCurrentRetailPermissionStates } from './retail-portal-permission.service.ts';

const denied = { outcome: 'DENIED' } as const;
const unavailable = { outcome: 'UNAVAILABLE' } as const;

// A revoke/regrant on the same binding invalidates an outstanding proof.
const currentProfileGrant = (
  states: Effect.Success<ReturnType<typeof readCurrentRetailPermissionStates>>,
  revision: string | undefined,
) => {
  const [grant, duplicate] = states.latest.filter((entry) => entry.permissionCode === 'retail.profile.read');
  return states.outcome === 'BINDING_AVAILABLE' &&
    states.bindingState === 'ACTIVE' &&
    String(states.bindingRevision) === revision &&
    grant?.state === 'GRANTED' &&
    duplicate === undefined
    ? grant.grantRevision
    : undefined;
};

/**
 * Identify one of this person's own Retail subjects, as for the portal subject list. This is not a
 * discovery permission. No price, purchase, membership, or protected visibility follows from it.
 * The scope of the transaction stays Core's; only the owner predicate takes the sealed person ID.
 */
const currentSubject = Effect.fn('RetailDiscovery.currentSubject')(function* currentSubject(
  transaction: ProfileScopedRoutineInvoker,
  scope: Pick<OperationalScope, 'tenantId' | 'legalEntityId'>,
  { channel, marketId, retailProfileId, tenantId }: IssueStorefrontDiscoveryProofRequest,
  principalId: string,
) {
  const { legalEntityId } = scope;
  if (tenantId !== scope.tenantId || legalEntityId === undefined || channel !== 'B2C') {
    return denied;
  }
  const services = profilePersistenceServicesForTransaction(transaction, { legalEntityId, principalId, tenantId });
  const profileRef = {
    moduleId: 'commerce.customer-context',
    resourceId: retailProfileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  } as const;
  const access = yield* services.retailAccessDecision.decideAccess(
    { profileRef, requiredPermission: 'retail.profile.read' },
    principalId,
    tenantId,
  );
  if (
    !access.decision.allowed ||
    access.authorizationFreshness.status !== 'CURRENT' ||
    Option.isNone(access.bindingRef) ||
    Option.isNone(access.bindingState) ||
    access.bindingState.value !== 'ACTIVE' ||
    access.bindingRef.value.tenantId !== tenantId
  ) {
    return denied;
  }
  const bindingId = access.bindingRef.value.resourceId;
  const restrictions = yield* readCurrentMarketSubjectRestrictionsFromServices(
    { subject: { kind: 'RETAIL_PROFILE', profileRef } },
    scope,
    services.marketSubjectRestrictionsCurrent,
  );
  if (restrictions.outcome === 'SUBJECT_RESTRICTIONS_UNAVAILABLE') {
    return unavailable;
  }
  if (
    restrictions.outcome !== 'SUBJECT_RESTRICTIONS_CURRENT' ||
    restrictions.profileState !== 'ACTIVE' ||
    restrictions.sellerConstraint.kind !== 'FIXED_SELLER' ||
    restrictions.sellerConstraint.sellerRef.tenantId !== tenantId ||
    !restrictionsAdmitMarket(restrictions, { channel, legalEntityId, marketId })
  ) {
    return denied;
  }
  const states = yield* readCurrentRetailPermissionStates(transaction, bindingId);
  const grantRevision = currentProfileGrant(states, access.authorizationFreshness.revision);
  if (grantRevision === undefined) {
    return denied;
  }
  return {
    outcome: 'IDENTIFIED',
    subject: {
      bindingId,
      bindingRevision: states.bindingRevision,
      grantRevision,
      profileRevision: restrictions.ownerRevision,
      retailProfileId,
    },
  } as const;
});

export const retailDiscoveryServices = (
  transaction: ProfileScopedRoutineInvoker,
  scope: Pick<OperationalScope, 'tenantId' | 'legalEntityId'>,
) => ({
  identify: (input: IssueStorefrontDiscoveryProofRequest, principalId: string) =>
    currentSubject(transaction, scope, input, principalId).pipe(
      Effect.catchTags({
        ReadHandlerNotFound: () => Effect.succeed(denied),
        ReadHandlerUnavailable: () => Effect.succeed(unavailable),
      }),
    ),
});
export type RetailDiscoveryServices = ReturnType<typeof retailDiscoveryServices>;
export const retailDiscoveryServicesForTransaction = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) => Effect.succeed(retailDiscoveryServices(transaction, scope));
