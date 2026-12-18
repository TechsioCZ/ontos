import type { OperationalScope } from '@app/core-runtime';
import type { CounterpartyDiscoveryProofRequest } from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof';
import { Effect, Option, Predicate } from 'effect';
import { restrictionsAdmitMarket } from '../api/customer-purchasing-context.read.ts';
import { readCurrentMarketSubjectRestrictionsFromServices } from '../api/market-subject-restrictions-current.read.ts';
import { listPrincipalCounterpartyGrants } from '../persistence/access-persistence.ts';
import { readPrincipalCounterpartySubjects } from '../persistence/counterparty-subject-persistence.ts';
import { profilePersistenceServicesForTransaction } from '../persistence/profile-persistence.ts';
import type { ProfileScopedRoutineInvoker } from '../persistence/profile-persistence.ts';
import { COUNTERPARTY_PRICE_PERMISSION } from './storefront-purchasing-context.service.ts';

const denied = { outcome: 'DENIED' } as const;
const unavailable = { outcome: 'UNAVAILABLE' } as const;

/** The same Counterparty Permission that shows a representative what the company is charged. No new permission. */
const discoveryPermission = COUNTERPARTY_PRICE_PERMISSION;

type GrantRows = Effect.Success<ReturnType<typeof listPrincipalCounterpartyGrants>>;

/**
 * Every ACTIVE grant of the discovery permission that covers this storefront, as `grant:revision` in a stable order.
 * A revoke and regrant changes a row's revision or replaces the row, so an outstanding proof no longer matches.
 */
const currentGrantRevision = (rows: GrantRows, counterpartyId: string, principalId: string, storefrontId: string) => {
  const current = rows
    .flatMap((row) =>
      row.counterparty_resource_id === counterpartyId &&
      row.principal_id === principalId &&
      row.permission_code === discoveryPermission &&
      row.state === 'ACTIVE' &&
      (row.storefront_resource_id === null || row.storefront_resource_id === storefrontId)
        ? [`${row.grant_id}:${row.revision}`]
        : [],
    )
    .toSorted();
  return current.length === 0 ? undefined : current.join(',');
};

/**
 * Identify one Counterparty this person may act for on this storefront, B2B Channel, Market and selling company.
 * Only the owner's own grant rows, profile and Purchasing Subject restrictions count; the person comes sealed from
 * Core, never from the request. No price, purchase or Assortment visibility follows from it.
 */
const currentSubject = Effect.fn('CounterpartyDiscovery.currentSubject')(function* currentSubject(
  transaction: ProfileScopedRoutineInvoker,
  scope: Pick<OperationalScope, 'tenantId' | 'legalEntityId'>,
  { channel, counterpartyId, marketId, storefrontAppId, tenantId }: CounterpartyDiscoveryProofRequest,
  principalId: string,
) {
  const { legalEntityId } = scope;
  if (tenantId !== scope.tenantId || legalEntityId === undefined || channel !== 'B2B') {
    return denied;
  }
  const subjects = yield* readPrincipalCounterpartySubjects(transaction, tenantId, principalId, storefrontAppId);
  // A profile under reconciliation offers no Counterparty in its place.
  if (!Predicate.isTagged(subjects, 'COUNTERPARTY_SUBJECTS_AVAILABLE')) {
    return denied;
  }
  const [subject, duplicate] = subjects.counterparties.filter(
    ({ counterpartyRef }) => counterpartyRef.tenantId === tenantId && counterpartyRef.resourceId === counterpartyId,
  );
  if (
    subject === undefined ||
    duplicate !== undefined ||
    !subject.permissions.includes(discoveryPermission) ||
    subject.state !== 'ACTIVE' ||
    subject.profileRef.tenantId !== tenantId
  ) {
    return denied;
  }
  const { profileRef } = subject;
  const services = profilePersistenceServicesForTransaction(transaction, { legalEntityId, principalId, tenantId });
  const restrictions = yield* readCurrentMarketSubjectRestrictionsFromServices(
    { subject: { counterpartyRef: subject.counterpartyRef, kind: 'COUNTERPARTY', profileRef } },
    scope,
    services.marketSubjectRestrictionsCurrent,
  );
  if (restrictions.outcome === 'SUBJECT_RESTRICTIONS_UNAVAILABLE') {
    return unavailable;
  }
  if (
    restrictions.outcome !== 'SUBJECT_RESTRICTIONS_CURRENT' ||
    restrictions.profileState !== 'ACTIVE' ||
    !restrictionsAdmitMarket(restrictions, { channel, legalEntityId, marketId })
  ) {
    return denied;
  }
  const grants = yield* listPrincipalCounterpartyGrants(transaction, counterpartyId, principalId).pipe(Effect.option);
  if (Option.isNone(grants)) {
    return unavailable;
  }
  const grantRevision = currentGrantRevision(grants.value, counterpartyId, principalId, storefrontAppId);
  if (grantRevision === undefined) {
    return denied;
  }
  return {
    outcome: 'IDENTIFIED',
    subject: {
      counterpartyId,
      grantRevision,
      kind: 'COUNTERPARTY',
      profileId: profileRef.resourceId,
      profileRevision: restrictions.ownerRevision,
    },
  } as const;
});

export const counterpartyDiscoveryServices = (
  transaction: ProfileScopedRoutineInvoker,
  scope: Pick<OperationalScope, 'tenantId' | 'legalEntityId'>,
) => ({
  identifyCounterparty: (input: CounterpartyDiscoveryProofRequest, principalId: string) =>
    currentSubject(transaction, scope, input, principalId).pipe(
      Effect.catchTag('ReadHandlerUnavailable', () => Effect.succeed(unavailable)),
    ),
});
export type CounterpartyDiscoveryServices = ReturnType<typeof counterpartyDiscoveryServices>;
