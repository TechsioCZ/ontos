import type { MessageTransport } from '@app/communications-contracts/prepared-submission';
import { Context, Effect, Layer } from 'effect';

/**
 * The handoff port toward the Messaging Adapter (step 22, D-E), in the PUBLISHED shape
 * (`@app/communications-contracts/prepared-submission`). Communications prepares and releases the whole message first and hands
 * the port only that prepared input; the adapter validates it, binds it to a provider and submits it, and answers with the
 * published result. It never asks an owner, never renders and never creates a business intent.
 *
 * Nothing here claims inbox delivery: `ACCEPTED` means the provider accepted the submission and nothing more.
 */
export class MessageHandoff extends Context.Service<MessageHandoff, MessageTransport>()(
  '@app/communications/domain/handoff/message-handoff/MessageHandoff',
) {}

/**
 * The only production composition today. Step 22 provides the Messaging Adapter; until it does, every handoff fails
 * closed with honest evidence that nothing was submitted. There is deliberately no Resend or EmailDeliveryService
 * adapter here: that is step 22's decision and its provider, not a convenience of this owner.
 */
export const unavailableMessageHandoffLayer = Layer.succeed(MessageHandoff, {
  bind: ({ attemptId, intentId, tenantId }) =>
    Effect.succeed({
      kind: 'NOT_SUBMITTED',
      result: {
        attemptId,
        intentId,
        outcome: { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' },
        tenantId,
      },
    }),
});
