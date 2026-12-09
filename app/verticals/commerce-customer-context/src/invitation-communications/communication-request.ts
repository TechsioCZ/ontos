import { CommunicationRequestSchema } from '@app/communications-contracts/communication-request';
import type { CommunicationRequestEncoded } from '@app/communications-contracts/communication-request';
import { COUNTERPARTY_INVITATION_COMMUNICATION as NAMES } from '@app/counterparty-invitation-contracts/counterparty-invitation-communication';
import { Effect, Schema } from 'effect';

import type { OutboxPayload } from '../../shared/outbox/commerce-customer-context-counterparty-invitation-communication-requested-v1.ts';

type CommittedProofDelivery = OutboxPayload['delivery'];

const INVITATION_RESOURCE_TYPE = 'commerce.customer-context.counterparty-access-invitation';

const decodeRequest = Schema.decodeUnknownEffect(CommunicationRequestSchema, { onExcessProperty: 'error' });
const encodeRequest = Schema.encodeEffect(CommunicationRequestSchema);

/**
 * The Communication Request of ONE committed invitation proof (#1405), built from the proof delivery reference alone. The
 * occurrence is the proof, so a Resend of the invitation is a new request and never reuses this one; the request states no
 * `resendOf`, because Communications resends nothing of an invitation. Its expiry is the invitation's own. The idempotency
 * key derives from the proof reference, so every redelivery of the reference lands on the one stored decision.
 *
 * It states no Privacy reference itself: the source worker adds Privacy's own references once Privacy bound the
 * invitation's recipient. Without them Communications stops the message as an unresolved Privacy context.
 */
export const counterpartyInvitationCommunicationRequest = (
  delivery: CommittedProofDelivery,
): Effect.Effect<CommunicationRequestEncoded, Schema.SchemaError> => {
  const { counterpartyRef, invitationRef, legalEntityId, proofReference, storefrontId } = delivery;
  const moduleId = NAMES.sourceModule;
  const invitationScope = {
    counterpartyRef: {
      moduleId: counterpartyRef.moduleId,
      resourceId: counterpartyRef.resourceId,
      resourceType: counterpartyRef.resourceType,
    },
    legalEntityId,
    tenantId: invitationRef.tenantId,
  };
  const scope =
    storefrontId === undefined
      ? invitationScope
      : {
          ...invitationScope,
          storefrontRef: { moduleId, resourceId: storefrontId, resourceType: NAMES.storefrontResourceType },
        };
  const issueRef = { moduleId, resourceId: delivery.issueActionInvocationId, resourceType: NAMES.issueResourceType };
  const encoded = {
    idempotency: {
      correlationId: invitationRef.resourceId,
      key: `commerce.customer-context.counterparty-invitation:${proofReference}`,
    },
    occurrence: { occurrenceId: proofReference, revision: 1, validUntil: delivery.expiresAt },
    originalRecipients: [
      {
        originalContact: {
          contactRef: { moduleId, resourceId: proofReference, resourceType: NAMES.contactResourceType },
          evidence: { kind: 'HISTORICAL_SNAPSHOT', snapshotRef: issueRef },
        },
        recipientRef: { moduleId, resourceId: invitationRef.resourceId, resourceType: NAMES.recipientResourceType },
        role: NAMES.recipientRole,
        scope,
        validAt: delivery.issuedAt,
      },
    ],
    purpose: NAMES.purpose,
    safeReferences: [
      {
        key: INVITATION_RESOURCE_TYPE,
        ref: { moduleId, resourceId: invitationRef.resourceId, resourceType: INVITATION_RESOURCE_TYPE },
      },
      { key: NAMES.issueResourceType, ref: issueRef },
    ],
    schemaVersion: 1,
    scope,
    source: { moduleKey: moduleId },
  } as const;
  // the published contract is the only judge of the request: a field it does not know is an error, never silently dropped
  return decodeRequest(encoded).pipe(Effect.flatMap(encodeRequest));
};
