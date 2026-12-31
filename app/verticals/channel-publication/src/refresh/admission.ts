import type { ActionCollectorMethods, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';

import { refreshIntents, refreshSchedules } from '../database/schema.ts';
import { ActivationEpochSchema, PublicationTargetIdSchema } from '../domain/identifiers.ts';
import { BusinessIntentKeys } from '../domain/intent.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { DEFAULT_REFRESH_INTERVAL_SECONDS } from '../operations/refresh-interval.ts';
import { requestRefresh } from '../operations/refresh-request.ts';
import type { refreshRequestedDomainEvents } from '../operations/refresh-request.ts';
import { nextDueIn } from '../operations/refresh-schedule.ts';
import { lockTarget } from '../operations/target-store.ts';
import { refreshFactsOf } from './facts.ts';
import { dueSlotOf } from './policy.ts';
import type { DueReason } from './policy.ts';

/*
 * The admission of one scheduled refresh (#1738, #1739). It decides again, under the target's row lock, whether the
 * target is due: the scheduler's own view is never trusted. One occasion is recorded as one refresh intent and announced
 * once through the outbox; the schedule moves to its next interval. Nothing is built here.
 */

export interface AdmissionInput {
  readonly ownerAdmitted?: true;
  readonly principalId: string;
  readonly targetId: string;
}

export interface AdmissionResult {
  readonly activationEpoch: number;
  readonly outcome: 'ADMITTED' | 'NOT_ACTIVE' | 'NOT_DUE';
  readonly reason?: DueReason;
}

const kindOf = (reason: DueReason) => {
  if (reason === 'INVALIDATION') {
    return 'INVALIDATION' as const;
  }
  return reason === 'CONFIGURATION' ? ('CONFIGURATION' as const) : ('SCHEDULED' as const);
};

/*
 * The answer names the due rule's reason from this table, so nothing read through the transaction is part of the
 * value the Action returns.
 */
const ANSWERED_REASONS = {
  BOOTSTRAP: 'BOOTSTRAP',
  BOUNDARY: 'BOUNDARY',
  CONFIGURATION: 'CONFIGURATION',
  INTENT: 'INTENT',
  INTERVAL: 'INTERVAL',
  INVALIDATION: 'INVALIDATION',
  RECOVERY: 'RECOVERY',
} as const satisfies Record<DueReason, DueReason>;

export const refreshAdmissionOver = (transaction: ScopedTransactionExecutor) => {
  const { tenantId } = transaction.scope;

  const admit = Effect.fn('RefreshAdmission.admit')(function* admit(
    collector: ActionCollectorMethods<typeof refreshRequestedDomainEvents>,
    { ownerAdmitted, principalId, targetId }: AdmissionInput,
  ) {
    const target = yield* lockTarget(transaction, targetId);
    const { activationEpoch } = target;
    if (target.intentState !== 'ACTIVE') {
      return { activationEpoch, outcome: 'NOT_ACTIVE' } satisfies AdmissionResult;
    }
    const { facts, intervalSeconds } = yield* refreshFactsOf(transaction, target);
    const due = dueSlotOf(facts, DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.orDie)));
    if (due === undefined) {
      return { activationEpoch, outcome: 'NOT_DUE' } satisfies AdmissionResult;
    }
    const businessIntentKey = BusinessIntentKeys.scheduledRefresh(
      PublicationTargetIdSchema.make(target.id),
      ActivationEpochSchema.make(activationEpoch),
      // An occasion someone else announced is not one the integration admitted: its message cannot be built from.
      ownerAdmitted === true ? `owner-admitted:${due.slot}` : due.slot,
    );
    const [admitted] = yield* transaction
      .select({ id: refreshIntents.id })
      .from(refreshIntents)
      .where(and(eq(refreshIntents.tenantId, tenantId), eq(refreshIntents.businessIntentKey, businessIntentKey)))
      .pipe(withLifecyclePersistenceFailure);
    if (admitted !== undefined) {
      return { activationEpoch, outcome: 'NOT_DUE' } satisfies AdmissionResult;
    }
    const request = { activationEpoch, businessIntentKey, kind: kindOf(due.reason), principalId, targetId: target.id };
    yield* requestRefresh(transaction, collector, ownerAdmitted === true ? { ...request, ownerAdmitted } : request);
    const interval = intervalSeconds ?? DEFAULT_REFRESH_INTERVAL_SECONDS;
    yield* transaction
      .insert(refreshSchedules)
      .values({
        intervalSeconds: interval,
        nextDueAt: nextDueIn(interval),
        targetId: target.id,
        tenantId,
      })
      .onConflictDoUpdate({
        set: { nextDueAt: nextDueIn(interval), updatedAt: sql`now()`, version: sql`${refreshSchedules.version} + 1` },
        target: [refreshSchedules.tenantId, refreshSchedules.targetId],
      })
      .pipe(withLifecyclePersistenceFailure);
    return { activationEpoch, outcome: 'ADMITTED', reason: ANSWERED_REASONS[due.reason] } satisfies AdmissionResult;
  });

  return { admit };
};
