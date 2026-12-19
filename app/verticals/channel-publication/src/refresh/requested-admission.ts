import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { Effect } from 'effect';

import type { PublicationTargetId } from '../domain/identifiers.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';
import { lockTarget } from '../operations/target-store.ts';
import { contained } from './contained.ts';
import { bringRefreshForward } from './owner-admission.ts';
import type { OwnerAdmissionContract } from './owner-admission.ts';
import { RestoreHold } from './restore-hold.ts';
import { verifiedTenantPhase } from './worker-phase.ts';

/** Brings the target forward, so that the scheduler asks for it as soon as the Tenant is released. */
const broughtForward = Effect.fn('Refresh.broughtForward')(function* broughtForward(
  transaction: LifecycleTransaction,
  targetId: PublicationTargetId,
) {
  const target = yield* lockTarget(transaction, targetId);
  yield* bringRefreshForward(transaction, targetId);
  return target;
});

/*
 * A request an operator or an activation announced is not one the Shell delegates to the owners, so the worker that
 * received it has the integration admit it at once instead of leaving it to the next scheduler tick (#1722, #1738). The
 * target is brought forward first: an admission that does not happen is asked again by the scheduler. As the scheduler,
 * it asks for nothing while the Tenant is held for a restore.
 */
export const admitRequested = Effect.fn('Refresh.admitRequested')(function* admitRequested(
  owners: OwnerAdmissionContract,
  context: OutboxWorkerHandlerContext,
  targetId: PublicationTargetId,
) {
  const target = yield* verifiedTenantPhase(context)((transaction) => broughtForward(transaction, targetId));
  if (yield* (yield* RestoreHold).holds(context.tenantId)) {
    yield* Effect.logWarning('A requested refresh is held until the restore of the Tenant is reconciled');
    return;
  }
  yield* contained(
    owners.admit(
      {
        compositionRevision: context.compositionRevision,
        idempotencyKey: `channel-publication.requested:${context.deliveryId}`,
        sellingLegalEntityId: target.sellingLegalEntityId ?? undefined,
        tenantId: context.tenantId,
      },
      targetId,
    ),
    'A requested refresh was not admitted; the scheduler asks again',
  ).pipe(Effect.annotateLogs({ targetId }));
});
