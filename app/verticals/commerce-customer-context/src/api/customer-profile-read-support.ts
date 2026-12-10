import { ReadHandlerNotFound } from '@app/core-runtime';
import { Match, Schema } from 'effect';
import type {
  CustomerProfileReadResponse,
  DurableCustomerProfileRead,
} from '../../shared/apis/customer-profile-read.ts';
import { BoundRetailProfileSubjectSchema } from '../../shared/domain/profile-contracts.ts';
import type {
  BoundRetailProfileSubject,
  CommerceCustomerProfileSubject,
} from '../../shared/domain/profile-contracts.ts';

export const customerProfileNotFound = () =>
  new ReadHandlerNotFound({
    code: 'read_handler_not_found',
    reason: 'The Customer Profile does not exist in the trusted Tenant',
  });

export const sameCommerceCustomerProfileSubject = (
  durable: CommerceCustomerProfileSubject,
  requested: CommerceCustomerProfileSubject,
): boolean => {
  if (durable.kind !== requested.kind) {
    return false;
  }
  return durable.kind === 'RETAIL' && requested.kind === 'RETAIL'
    ? durable.partyRef.resourceId === requested.partyRef.resourceId &&
        durable.partyRef.tenantId === requested.partyRef.tenantId &&
        durable.sellingLegalEntityRef.resourceId === requested.sellingLegalEntityRef.resourceId &&
        durable.sellingLegalEntityRef.tenantId === requested.sellingLegalEntityRef.tenantId
    : durable.kind === 'COUNTERPARTY' &&
        requested.kind === 'COUNTERPARTY' &&
        durable.counterpartyRef.resourceId === requested.counterpartyRef.resourceId &&
        durable.counterpartyRef.tenantId === requested.counterpartyRef.tenantId;
};

type RequestedSubject = BoundRetailProfileSubject | CommerceCustomerProfileSubject;

const isBoundRetail = Schema.is(BoundRetailProfileSubjectSchema);

const sameSellingLegalEntity = (
  durable: BoundRetailProfileSubject['sellingLegalEntityRef'],
  requested: BoundRetailProfileSubject['sellingLegalEntityRef'],
) => durable.resourceId === requested.resourceId && durable.tenantId === requested.tenantId;

/** The durable subject answers the request; a bound Retail request states only the company of the profile. */
export const matchesProfileReadSubject = (
  durable: CommerceCustomerProfileSubject,
  requested: RequestedSubject,
): boolean => {
  if (isBoundRetail(requested)) {
    return (
      durable.kind === 'RETAIL' &&
      sameSellingLegalEntity(durable.sellingLegalEntityRef, requested.sellingLegalEntityRef)
    );
  }
  return sameCommerceCustomerProfileSubject(durable, requested);
};

/** The subject an owner record is about. */
export const durableSubjectOf = (result: DurableCustomerProfileRead): CommerceCustomerProfileSubject =>
  Match.value(result).pipe(
    Match.tag('PROFILE_AVAILABLE', ({ profile }) => profile.subject),
    Match.tag('PROFILE_RECONCILIATION_REQUIRED', ({ targetSubject }) => targetSubject),
    Match.exhaustive,
  );

/** A Party-free request is answered without any Party reference or evidence that names one. */
export const answerForSubject = (
  durable: DurableCustomerProfileRead,
  requested: RequestedSubject,
): CustomerProfileReadResponse => {
  if (!isBoundRetail(requested)) {
    return durable;
  }
  return Match.value(durable).pipe(
    Match.withReturnType<CustomerProfileReadResponse>(),
    Match.tag('PROFILE_AVAILABLE', ({ completeness, profile, unavailableSections }) => ({
      _tag: 'BOUND_PROFILE_AVAILABLE',
      completeness,
      profile: { revision: profile.revision, state: profile.state },
      unavailableSections,
    })),
    Match.tag('PROFILE_RECONCILIATION_REQUIRED', () => ({ _tag: 'BOUND_PROFILE_RECONCILIATION_REQUIRED' })),
    Match.exhaustive,
  );
};
