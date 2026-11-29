import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { eq } from 'drizzle-orm';
import { Effect } from 'effect';

import { withContentPersistenceFailure } from './persistence-failure.ts';
import { changePositions } from './schema.ts';

/**
 * The Tenant's committed change position, 0 before the first change. A position is committed only after every earlier
 * one, so rows read afterwards up to it have no gap.
 */
export const committedChangePosition = (transaction: ScopedTransactionExecutor, tenantId: string) =>
  Effect.fn('Content.committedChangePosition')(function* committedPosition() {
    const [row] = yield* transaction
      .select({ position: changePositions.position })
      .from(changePositions)
      .where(eq(changePositions.tenantId, tenantId));
    return row?.position ?? 0;
  }, withContentPersistenceFailure);
