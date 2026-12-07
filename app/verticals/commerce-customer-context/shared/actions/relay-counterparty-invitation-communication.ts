import { Schema } from 'effect';

import { OutboxPayloadSchema as InvitationDeliveryRequestedPayloadSchema } from '../outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';

/**
 * What the invitation communication relay hands to this module's own source worker (#1405): the reference-only content of
 * ONE committed proof delivery request, exactly as the owner's invitation transaction published it. An integration
 * credential cannot select a company, so the Legal Entity travels here and the Tenant is compared with the trusted scope.
 * Nothing in it can represent an address, a proof, a claim link or a Permission, and it authorizes no message: the owner's
 * assessment and release decide anew.
 */
export const RelayCounterpartyInvitationCommunicationPayloadSchema = Schema.Struct({
  delivery: InvitationDeliveryRequestedPayloadSchema,
});
export type RelayCounterpartyInvitationCommunicationPayload =
  typeof RelayCounterpartyInvitationCommunicationPayloadSchema.Type;

/** The reference is queued for the source worker; whether a message leaves is decided by Communications, never here. */
export const RelayCounterpartyInvitationCommunicationResultSchema = Schema.Struct({
  outcome: Schema.Literal('RELAYED'),
});
export type RelayCounterpartyInvitationCommunicationResult =
  typeof RelayCounterpartyInvitationCommunicationResultSchema.Type;
