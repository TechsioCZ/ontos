import type { ActionCollectorMethods, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect } from 'effect';

import { RefreshIntentIdSchema } from '../../shared/operator-contracts.ts';
import {
  OutboxPayloadSchema,
  outboxProducerModuleKey,
  outboxTopic,
} from '../../shared/outbox/commerce-channel-publication-refresh-admitted-v1.ts';
import { createAdmitScheduledRefreshCommerceChannelPublicationRefreshAdmittedV1OutboxMessage as refreshAdmitted } from '../actions/admit-scheduled-refresh-commerce-channel-publication-refresh-admitted-v1.outbox-message.ts';
import { refreshIntents } from '../database/schema.ts';
import { ActivationEpochSchema, PublicationTargetIdSchema } from '../domain/identifiers.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';

/*
 * How an operator Action asks for a rebuild (#1738, #1743): it records the intent and announces it through the outbox
 * in its own transaction, and returns. It builds nothing and issues nothing. The message names the recorded intent, so
 * the worker reads the current facts itself and does not act on what was true when the message was written.
 */

/** The domain event every operator Action that asks for a rebuild declares. */
export const refreshRequestedDomainEvents = { [outboxTopic]: OutboxPayloadSchema } as const;

export interface RefreshRequest {
  readonly activationEpoch: number;
  readonly businessIntentKey: string;
  readonly kind: 'CONFIGURATION' | 'INVALIDATION' | 'MANUAL' | 'SCHEDULED';
  /** Only the integration's admission Action states it. */
  readonly ownerAdmitted?: true;
  readonly principalId: string;
  readonly targetId: string;
}

const announce = Effect.fn('RefreshRequest.announce')(function* announce(
  collector: ActionCollectorMethods<typeof refreshRequestedDomainEvents>,
  data: (typeof OutboxPayloadSchema.Type)['data'],
) {
  const event = yield* collector.addDomainEvent({
    eventType: outboxTopic,
    payloadJson: { data },
    producerModuleKey: outboxProducerModuleKey,
    subjectModuleKey: outboxProducerModuleKey,
    subjectResourceId: data.targetId,
    subjectResourceType: 'commerce.channel-publication.publication-target',
  });
  yield* collector.addOutboxMessage(event, refreshAdmitted({ data }));
});

export const requestRefresh = Effect.fn('RefreshRequest.record')(function* requestRefresh(
  transaction: ScopedTransactionExecutor,
  collector: ActionCollectorMethods<typeof refreshRequestedDomainEvents>,
  request: RefreshRequest,
) {
  const [intent] = yield* transaction
    .insert(refreshIntents)
    .values({
      activationEpoch: request.activationEpoch,
      businessIntentKey: request.businessIntentKey,
      kind: request.kind,
      requestedByPrincipalId: request.principalId,
      targetId: request.targetId,
      tenantId: transaction.scope.tenantId,
    })
    .returning({ id: refreshIntents.id })
    .pipe(withLifecyclePersistenceFailure);
  if (intent === undefined) {
    return yield* Effect.die('a refresh intent insert returned no row');
  }
  const intentId = RefreshIntentIdSchema.make(intent.id);
  const named = {
    activationEpoch: ActivationEpochSchema.make(request.activationEpoch),
    intentId,
    targetId: PublicationTargetIdSchema.make(request.targetId),
  };
  yield* announce(
    collector,
    request.ownerAdmitted === true ? { ...named, ownerAdmitted: request.ownerAdmitted } : named,
  );
  return intentId;
});

/** Announces the delivery that takes in what the target's owners say changed. It requests no build. */
export const announceSignalCheck = (
  collector: ActionCollectorMethods<typeof refreshRequestedDomainEvents>,
  { activationEpoch, targetId }: { readonly activationEpoch: number; readonly targetId: string },
) =>
  announce(collector, {
    activationEpoch: ActivationEpochSchema.make(activationEpoch),
    ownerAdmitted: true,
    signalsOnly: true,
    targetId: PublicationTargetIdSchema.make(targetId),
  });
