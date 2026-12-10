import type { PrivacyRetentionObligationsResponse } from '@app/commerce-customer-context/api/privacy-retention-obligations';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Match, Option } from 'effect';

import type { PrivacyOwnerObservation } from '../../shared/domain/owner-inventory.ts';

/**
 * Privacy's side of the commerce-customer-context retention obligations Read (AD-12; #1661, #1664). The owner states, for the
 * trusted Tenant and for no subject, the retention obligations it hands to the Privacy owner. Privacy shows each one on the
 * owner's inventory entry as a configuration gap whose inputs the Privacy owner supplies. It concludes no coverage, chooses no
 * retention value and states no obligation status: only the External Obligation ledger states one. An answer for another
 * Tenant, a refusal, an outage and a rejected request are UNAVAILABLE with their kind named, so none can read as complete.
 */

export const CUSTOMER_CONTEXT_MODULE_ID = 'commerce.customer-context';

/** The request carries nothing: the trusted Tenant is the caller's own, and no subject is named. */
export const customerContextRetentionRequest = {} as const;

export interface CustomerContextObservation {
  readonly availability: 'AVAILABLE' | 'UNAVAILABLE';
  readonly observation: PrivacyOwnerObservation;
}

const refused = (observedAt: string, reason: string): CustomerContextObservation => ({
  availability: 'UNAVAILABLE',
  observation: { moduleId: CUSTOMER_CONTEXT_MODULE_ID, observedAt, outcome: 'UNAVAILABLE', reason, resourceRefs: [] },
});

const observationOfAnswer = (
  tenantId: string,
  answer: PrivacyRetentionObligationsResponse,
  observedAt: string,
): Option.Option<CustomerContextObservation> => {
  if (answer.tenantId !== tenantId || answer.ownerCapability !== CUSTOMER_CONTEXT_MODULE_ID) {
    return Option.some(refused(observedAt, 'OWNER_ANSWER_IS_FOR_ANOTHER_TENANT_OR_OWNER'));
  }
  // an owner that states no obligation adds nothing: the entry stays what it was without the answer
  if (answer.obligations.length === 0) {
    return Option.none();
  }
  return Option.some({
    availability: 'AVAILABLE',
    observation: {
      configuration: answer.obligations.map(({ category, handoff, pendingInputs }) => ({
        category,
        gapInputs: pendingInputs.map((input) => ({ input, owner: handoff.handedTo })),
        state: 'CONFIGURATION_GAP' as const,
      })),
      moduleId: CUSTOMER_CONTEXT_MODULE_ID,
      observedAt,
      outcome: 'OWNER_OBLIGATION_OPEN',
      reason: 'OWNER_RETENTION_INPUTS_PENDING',
      resourceRefs: [],
    },
  });
};

/** What Privacy may conclude from one governed call to the owner's retention obligations Read. */
export const customerContextObservationOf = (
  tenantId: string,
  outcome: CallOutcome<PrivacyRetentionObligationsResponse>,
  observedAt: string,
): Option.Option<CustomerContextObservation> =>
  Match.valueTags(outcome, {
    Forbidden: () => Option.some(refused(observedAt, 'OWNER_READ_FORBIDDEN')),
    NotFound: () => Option.some(refused(observedAt, 'OWNER_SCOPE_NOT_FOUND')),
    Ok: ({ value }) => observationOfAnswer(tenantId, value, observedAt),
    Rejected: () => Option.some(refused(observedAt, 'OWNER_REJECTED_THE_REQUEST')),
    Unavailable: () => Option.some(refused(observedAt, 'OWNER_UNAVAILABLE')),
  });
