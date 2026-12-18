import { Effect } from 'effect';

import { lockTarget } from '../operations/target-store.ts';
import { applyContinuity } from './continuity.ts';
import { inTenantTransaction } from './tenant-transaction.ts';

/*
 * A target whose admission keeps failing is never built, so no attempt applies the continuity rule to what it publishes
 * (#1724, #1740): a rotated or revoked integration credential, or a lost binding, would keep a revision issued that
 * nothing confirms any more. The scheduler applies the rule itself for such a target, long overdue: its context cannot
 * be verified. A revision that every owner statement still bounds stays issued until a bound passes.
 */
export const continueUnadmitted = (
  tenantId: string,
  { slot, targetId }: { readonly slot: string; readonly targetId: string },
) =>
  inTenantTransaction(tenantId, (transaction) =>
    lockTarget(transaction, targetId).pipe(
      Effect.andThen(
        applyContinuity(transaction, {
          occasion: `unadmitted:${targetId}:${slot}`,
          staged: { _tag: 'NotStaged', reason: 'CONTEXT_NOT_VERIFIED' },
          targetId,
        }),
      ),
    ),
  ).pipe(
    Effect.tap((decision) =>
      decision === 'STOPPED'
        ? Effect.logWarning('A publication that cannot be admitted and verified is not issued')
        : Effect.void,
    ),
  );
