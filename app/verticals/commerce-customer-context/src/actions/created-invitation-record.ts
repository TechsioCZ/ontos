import type { ActionHandlerContext } from '@app/core-runtime';
import { Effect, Option } from 'effect';
import type { CreateCounterpartyAccessInvitationPayload } from '../../shared/actions/create-counterparty-access-invitation.ts';
import type { PrincipalRef } from '../../shared/domain/access-contract.ts';
import type { CreateCounterpartyAccessInvitationOutcome } from '../../shared/domain/access-port.ts';
import { auditEvidence, recordAccessRead } from './access-action-support.ts';
import { createCreateCounterpartyAccessInvitationCommerceCustomerContextCounterpartyInvitationDeliveryRequestedV1OutboxMessage as createDeliveryRequestedOutboxMessage } from './create-counterparty-access-invitation-commerce-customer-context-counterparty-invitation-delivery-requested-v1.outbox-message.ts';
import {
  CreateCounterpartyAccessInvitationCommerceCustomerContextCounterpartyAccessInvitationCreatedV1OutboxPayloadSchema as AccessInvitationCreatedEventSchema,
  createCreateCounterpartyAccessInvitationCommerceCustomerContextCounterpartyAccessInvitationCreatedV1OutboxMessage as createInvitationCreatedOutboxMessage,
} from './create-counterparty-access-invitation.commerce-customer-context-counterparty-access-invitation-created-v1.outbox-message.ts';
import { invitationDeliveryRequestedPayload, invitationMessageContactOf } from './invitation-action-support.ts';
import type { CreateInvitationServices } from './invitation-contact-preflight.ts';

export const invitationCreatedEvents = {
  'commerce.customer-context.counterparty-access-invitation-created.v1': AccessInvitationCreatedEventSchema,
} as const;

/** The evidence, event and delivery request of an invitation the owner has just stored, in its own transaction. */
export const recordCreatedInvitation = Effect.fn('CounterpartyInvitation.recordCreated')(function* recordCreated<
  Services extends Pick<CreateInvitationServices, 'recordMessageNotDeliverable'>,
>(
  {
    actor,
    legalEntityId,
    payload,
    result,
  }: {
    readonly actor: PrincipalRef;
    readonly legalEntityId: string;
    readonly payload: CreateCounterpartyAccessInvitationPayload;
    readonly result: CreateCounterpartyAccessInvitationOutcome;
  },
  context: ActionHandlerContext<typeof invitationCreatedEvents, Services>,
) {
  const contactPoint = invitationMessageContactOf(payload);
  const { invitation } = result;
  yield* recordAccessRead(context, payload.counterpartyRef, 'counterparty-access-invitation-create');
  yield* context.recordAuditEvidence(
    auditEvidence({
      actor,
      counterpartyRef: payload.counterpartyRef,
      invitationRef: invitation.invitationRef,
      outcome: result.outcome,
      reason: payload.reason,
      scope: payload.scope,
    }),
  );
  if (result.outcome === 'CREATED') {
    const eventPayload = {
      catalogVersion: invitation.catalogVersion,
      counterpartyRef: invitation.counterpartyRef,
      createdAt: invitation.createdAt,
      deliveryMethod: invitation.deliveryMethod,
      deliveryReference: invitation.deliveryReference,
      expiresAt: invitation.expiresAt,
      intendedPermissions: invitation.intendedPermissions,
      invitationRef: invitation.invitationRef,
      invitedBy: invitation.invitedBy,
      revision: invitation.revision,
      scope: invitation.scope,
    };
    const event = yield* context.addDomainEvent({
      eventType: 'commerce.customer-context.counterparty-access-invitation-created.v1',
      payloadJson: eventPayload,
      producerModuleKey: invitation.invitationRef.moduleId,
      subjectModuleKey: invitation.invitationRef.moduleId,
      subjectResourceId: invitation.invitationRef.resourceId,
      subjectResourceType: invitation.invitationRef.resourceType,
    });
    yield* context.addOutboxMessage(event, createInvitationCreatedOutboxMessage(eventPayload));
    // Commits with the invitation and the sealed proof; a rollback leaves no work that could release it (#1661).
    if (result.deliveryRequest !== undefined && Option.isNone(contactPoint)) {
      yield* context.services.recordMessageNotDeliverable({
        invitationId: invitation.invitationRef.resourceId,
        proofReference: result.deliveryRequest.proofReference,
      });
    } else if (result.deliveryRequest !== undefined) {
      yield* context.addOutboxMessage(
        event,
        createDeliveryRequestedOutboxMessage(
          invitationDeliveryRequestedPayload({
            deliveryRequest: result.deliveryRequest,
            invitation,
            issueActionInvocationId: context.actionInvocationId,
            legalEntityId,
          }),
        ),
      );
    }
  }
  return { invitation, outcome: result.outcome };
});
