import { Clock, DateTime, Effect, Option } from 'effect';
import { OutboxWorkerDeferred } from '@app/core-runtime/outbox/worker';

import type { OutboxPayload as InvitationDeliveryReference } from '../../shared/outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';
import { OUTBOX_WORKER_GENERATED_DEFAULTS } from '../portal-auth/communications/outbox-worker-defaults.ts';

/**
 * How far ahead an invitation hop that an owner left unanswered is asked again: the worker retry policy's backoff ceiling.
 * It is also each hop worker's `maxDeferralMs`.
 */
export const INVITATION_HOP_RETRY_STEP_MS = OUTBOX_WORKER_GENERATED_DEFAULTS.retryPolicy.maxBackoffMs;

/**
 * What an invitation hop does with an outage of the owner it asks (#1664, #1598 BR-09, T3-31): while the invitation is
 * valid, it asks again one step later, as a deferral Core never charges to the retry budget, so a longer outage that ends
 * before the expiry still requests the message. Once the invitation has expired, nothing valid is left to request: the
 * delivery ends with a warning and nothing is requested. Once the relay has committed, the outcome observer records that
 * on the proof at its hard stop (`NOT_SUBMITTED` / `NOT_SUBMITTED_BY_EXPIRY`); a relay that never committed leaves only
 * this warning, as the Tenant-wide relay hop has no company scope to record in. A revocation is not visible here; the
 * owner's release refuses it downstream. The hop messages carry no completion debt, so a waiting delivery holds no release drain.
 */
export const waitWhileInvitationValid = Effect.fn('InvitationHop.waitWhileValid')(function* waitWhileValid(
  delivery: Pick<InvitationDeliveryReference, 'expiresAt' | 'invitationRef' | 'proofReference'>,
  code: string,
) {
  const now = yield* Clock.currentTimeMillis;
  const annotations = Effect.annotateLogs({
    code,
    invitationId: delivery.invitationRef.resourceId,
    proofReference: delivery.proofReference,
  });
  const expiry = DateTime.make(delivery.expiresAt);
  if (Option.isSome(expiry) && now < expiry.value.epochMilliseconds) {
    yield* Effect.logWarning(
      'An owner did not answer an invitation hop; it is asked again while the invitation is valid',
    ).pipe(annotations);
    return yield* new OutboxWorkerDeferred({ wakeAtMs: now + INVITATION_HOP_RETRY_STEP_MS });
  }
  return yield* Effect.logWarning(
    'The invitation expired before its message could be requested; it is not requested',
  ).pipe(annotations);
});
