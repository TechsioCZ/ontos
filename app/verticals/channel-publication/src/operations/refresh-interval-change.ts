import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import { Effect } from 'effect';

import type { SetRefreshIntervalPayloadSchema } from '../../shared/operator-contracts.ts';
import { ScheduleVersionConflict } from '../../shared/operator-errors.ts';
import { refreshSchedules } from '../database/schema.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { nextDueIn } from './refresh-schedule.ts';
import { lockTarget } from './target-store.ts';

/** How often a routine rebuild of one target is asked for. A shorter interval brings the next one forward; a longer one never delays it. */
export const setRefreshInterval = Effect.fn('TargetOperations.setRefreshInterval')(function* setRefreshInterval(
  transaction: ScopedTransactionExecutor,
  { expectedScheduleVersion, intervalSeconds, targetId }: typeof SetRefreshIntervalPayloadSchema.Type,
) {
  const { tenantId } = transaction.scope;
  yield* lockTarget(transaction, targetId);
  const ofTarget = and(eq(refreshSchedules.tenantId, tenantId), eq(refreshSchedules.targetId, targetId));
  const [schedule] = yield* transaction
    .select()
    .from(refreshSchedules)
    .where(ofTarget)
    .for('no key update')
    .pipe(withLifecyclePersistenceFailure);
  if (schedule === undefined) {
    return yield* Effect.die('a publication target has no refresh schedule');
  }
  if (schedule.version !== expectedScheduleVersion) {
    return yield* new ScheduleVersionConflict({ code: 'refresh_schedule_version_conflict' });
  }
  if (schedule.intervalSeconds === intervalSeconds) {
    return { intervalSeconds, outcome: 'UNCHANGED' as const, scheduleVersion: schedule.version };
  }
  const scheduleVersion = schedule.version + 1;
  yield* transaction
    .update(refreshSchedules)
    .set({
      intervalSeconds,
      nextDueAt: sql`least(${refreshSchedules.nextDueAt}, ${nextDueIn(intervalSeconds)})`,
      updatedAt: sql`now()`,
      version: scheduleVersion,
    })
    .where(ofTarget)
    .pipe(withLifecyclePersistenceFailure);
  return { intervalSeconds, outcome: 'UPDATED' as const, scheduleVersion };
});
