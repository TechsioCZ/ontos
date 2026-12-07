import { Schema } from 'effect';

import { CommunicationRequestIdSchema, MessageIntentIdSchema } from './communication-intake.ts';

/**
 * The handoff relay (#1618): the ask for an evaluation of one decided Message Intent, the first one or a continuation its
 * history allows (#1632). The intake Action runs as the source workload's system Principal, and the Shell issues no owner
 * call from such an invocation, so the relay worker hands each prepared intent to this Action under an integration
 * principal. It carries identities only.
 */
export const RelayMessageHandoffPayloadSchema = Schema.Struct({
  intentId: MessageIntentIdSchema,
  requestId: CommunicationRequestIdSchema,
});
export type RelayMessageHandoffPayload = typeof RelayMessageHandoffPayloadSchema.Type;

export const RelayMessageHandoffResultSchema = Schema.Struct({ outcome: Schema.Literal('REQUESTED') });
