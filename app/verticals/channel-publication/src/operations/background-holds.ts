import type { ScopedTransactionExecutor, SystemPrincipalContextResolver } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Option, Predicate } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import type { StatusSummaryResponseContract } from '../../shared/diagnostic-contracts.ts';
import { refreshSchedules } from '../database/schema.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { DUE_AGE_WARNING_MS } from '../refresh/policy.ts';
import type { RestoreHold } from '../refresh/restore-hold.ts';
import {
  refreshSchedulerWorkload,
  revisionBuilderWorkload,
  signalIntakeWorkload,
  withdrawalWorkload,
} from '../refresh/system-workloads.ts';

/*
 * Why the background work of a target is not being done (#1741), as far as a Read of this deployment can see: the restore
 * hold, the Tenant's workload enrollments and work that has waited too long. A dead delivery is kept by Core and is not
 * read here; it shows as a request nothing answered.
 */

type Status = typeof StatusSummaryResponseContract.Type;

/** What a deployment answers the question with, beside the transaction of the Read. */
export interface HoldSources {
  readonly principals: typeof SystemPrincipalContextResolver.Service;
  readonly random: typeof SecureRandom.SecureRandom.Service;
  readonly restoreHold: typeof RestoreHold.Service;
}
export type BackgroundHold = NonNullable<Status['holds']>[number];

const WORKLOADS = [
  [refreshSchedulerWorkload, 'REFRESH_SCHEDULER_NOT_ENROLLED'],
  [revisionBuilderWorkload, 'REVISION_BUILDER_NOT_ENROLLED'],
  [signalIntakeWorkload, 'SIGNAL_INTAKE_NOT_ENROLLED'],
  [withdrawalWorkload, 'WITHDRAWAL_WORKER_NOT_ENROLLED'],
] as const;

/** What the restore hold of this deployment says of the Tenant. A Read only reports it and is never held itself. */
const restoreHoldOf = (restoreHold: typeof RestoreHold.Service, tenantId: string) => {
  const verdict = restoreHold.verdictOf(tenantId);
  if (verdict === 'allowed') {
    return Option.none<BackgroundHold>();
  }
  return Option.some<BackgroundHold>(verdict === 'held' ? 'RESTORE_HELD' : 'RESTORE_HOLD_UNREADABLE');
};

/** Each workload whose Principal does not stand now; one that cannot be asked is named apart and never counted as fine. */
const enrollmentHoldsOf = Effect.fn('BackgroundHolds.enrollments')(function* enrollmentHoldsOf(
  { principals, random }: HoldSources,
  tenantId: string,
) {
  const held = yield* Effect.forEach(
    WORKLOADS,
    ([registration, hold]) =>
      random.uuidV4().pipe(
        Effect.orDie,
        Effect.flatMap((runReference) => principals.resolveEnrolled({ registration, runReference, tenantId })),
        Effect.as(Option.none<BackgroundHold>()),
        Effect.catch((error) =>
          Effect.succeed(
            Option.some<BackgroundHold>(
              Predicate.isTagged(error, 'SystemPrincipalContextDeniedError') ? hold : 'ENROLLMENT_NOT_ESTABLISHED',
            ),
          ),
        ),
      ),
    { concurrency: 1 },
  );
  return [...new Set(held.flatMap(Option.toArray))];
});

/** The work that has waited longer than a tick could explain: a due refresh of an active target and open requests. */
const waitingOf = Effect.fn('BackgroundHolds.waiting')(function* waitingOf(
  transaction: ScopedTransactionExecutor,
  status: Status,
) {
  const now = DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.orDie));
  const long = (since: DateTime.Utc) => now - DateTime.toEpochMillis(since) > DUE_AGE_WARNING_MS;
  const unanswered = status.openRefreshRequests.some(({ requestedAt }) => long(requestedAt));
  const [schedule] = yield* transaction
    .select({ nextDueAt: refreshSchedules.nextDueAt })
    .from(refreshSchedules)
    .where(
      and(
        eq(refreshSchedules.tenantId, transaction.scope.tenantId),
        eq(refreshSchedules.targetId, status.target.targetId),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);
  const overdue =
    status.target.intent.state === 'ACTIVE' &&
    schedule !== undefined &&
    long(DateTime.fromDateUnsafe(schedule.nextDueAt));
  return [
    ...(overdue ? (['REFRESH_OVERDUE'] as const) : []),
    ...(unanswered ? (['REFRESH_REQUEST_UNANSWERED'] as const) : []),
  ];
});

/** The status with its holds, when there are any. */
export const withBackgroundHolds = Effect.fn('BackgroundHolds.add')(function* addHolds(
  sources: HoldSources,
  transaction: ScopedTransactionExecutor,
  status: Status,
) {
  // One after another: two of them read over the Read's own transaction.
  const { enrollments, waiting } = yield* Effect.all(
    {
      enrollments: enrollmentHoldsOf(sources, transaction.scope.tenantId),
      waiting: waitingOf(transaction, status),
    },
    { concurrency: 1 },
  );
  const holds = [
    ...Option.toArray(restoreHoldOf(sources.restoreHold, transaction.scope.tenantId)),
    ...enrollments,
    ...waiting,
  ];
  return holds.length === 0 ? status : { ...status, holds };
});
