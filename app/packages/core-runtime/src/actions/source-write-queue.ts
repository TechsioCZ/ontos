import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import {
  readVerifiedGatewayRouteScope,
  readVerifiedGatewayWorkload,
} from '../auth/system-principal-context-provenance.ts';
import type { CoreTransaction } from '../db/types.ts';
import type { OperationalScope } from '../operations/context.ts';
import { createActionTransactionErrorWithCause } from './transaction-error.ts';

/**
 * Work of an external source, as the Shell signed it: a delivery of a registered workload or a call of an enrolled
 * source route. A person's own write and a storefront customer's write carry neither.
 */
const isSourceWrite = (scope: OperationalScope): boolean =>
  readVerifiedGatewayWorkload(scope) !== undefined || readVerifiedGatewayRouteScope(scope) !== undefined;

/**
 * Lets one source write of a Tenant at a time reach the Tenant row `recheckWrite` locks; the others wait for one
 * another here, in the order they came, until the first commits. The row therefore has at most one import holding it
 * or waiting for it, and a customer's write waits for that one instead of for the whole import.
 *
 * Take it immediately before that row lock and never while holding it: whoever holds this lock then holds the row or
 * waits for it, so a write waiting here waits for nobody it would not have waited for at the row.
 */
export const queueSourceWrite = Effect.fn('SourceWriteQueue.wait')(function* queueSourceWrite(
  transaction: Pick<CoreTransaction, 'execute'>,
  scope: OperationalScope,
) {
  if (!isSourceWrite(scope)) {
    return yield* Effect.void;
  }
  const queueKey = `core.source-write:${scope.tenantId}`;
  yield* transaction
    .execute(sql`select pg_advisory_xact_lock(hashtextextended(${queueKey}, 0))`, 'objects')
    .pipe(
      Effect.mapError((cause) =>
        createActionTransactionErrorWithCause(
          { code: 'action_transaction_failed', reason: 'The source write could not wait for its turn' },
          cause,
        ),
      ),
    );
  return yield* Effect.void;
});
