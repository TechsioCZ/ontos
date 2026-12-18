import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, asc, eq } from 'drizzle-orm';

import { withdrawalPathEffects } from '../database/schema.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';

/** What is proven about each public path of one withdrawal (#1742). */
export const pathsOfWithdrawal = (transaction: ScopedTransactionExecutor, withdrawalId: string) =>
  transaction
    .select({
      effect: withdrawalPathEffects.effect,
      evidenceRef: withdrawalPathEffects.evidenceRef,
      path: withdrawalPathEffects.path,
    })
    .from(withdrawalPathEffects)
    .where(
      and(
        eq(withdrawalPathEffects.tenantId, transaction.scope.tenantId),
        eq(withdrawalPathEffects.withdrawalId, withdrawalId),
      ),
    )
    .orderBy(asc(withdrawalPathEffects.path))
    .pipe(withLifecyclePersistenceFailure);

export const pathEffectOf = ({
  effect,
  evidenceRef,
  path,
}: {
  readonly effect: string;
  readonly evidenceRef: string | null;
  readonly path: string;
}) => (evidenceRef === null ? { effect, path } : { effect, evidenceRef, path });
