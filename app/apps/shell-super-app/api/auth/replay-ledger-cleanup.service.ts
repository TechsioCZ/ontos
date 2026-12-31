import {
  GatewayAssertionRedemptionUnavailableError,
  recoverSqlTransactionError,
  startGatewayAssertionRedemptionCleanup,
} from '@app/core-runtime';
import { GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS } from '@app/shared-contracts';
import { getTableName, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Duration, Effect } from 'effect';

import { gatewayAssertionRedemptions, gatewayRelayExchanges } from './db/schema.ts';
import type { AuthDatabaseExecutor } from './db/types.ts';

/** The longest one redemption may run. */
export const REDEMPTION_TIMEOUT = Duration.seconds(5);
/** Evidence outlives its expiry by the clock skew plus the longest redemption that could have started before it. */
const RETENTION_SECONDS = GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS + Duration.toSeconds(REDEMPTION_TIMEOUT);
const CLEANUP_BATCH = 1000;

/** The Shell's single-use ledgers and the columns of the unique index that alone decides a claim. */
const LEDGERS = {
  assertions: { identity: sql`issuer, audience, jti`, table: gatewayAssertionRedemptions },
  exchanges: { identity: sql`source_jti, exchange_id`, table: gatewayRelayExchanges },
} as const;

/** The key whose advisory lock the one working cleaner of a ledger holds. */
export const replayLedgerCleanupLock = (ledger: keyof typeof LEDGERS) =>
  `ontos.shell.replay-ledger-cleanup.${getTableName(LEDGERS[ledger].table)}`;

/**
 * Removes evidence that expired before `expiredBefore`, in statements of its own. One cleaner works on a ledger at a
 * time; another one finds the lock taken, removes nothing and does not wait. It is an advisory lock because the runtime
 * role may only select, insert and delete here, and a row lock needs the right to update.
 */
export const pruneReplayLedger = (
  executor: Pick<AuthDatabaseExecutor, 'execute'>,
  ledger: keyof typeof LEDGERS,
  expiredBefore: SQL<Date>,
) => {
  const { identity, table } = LEDGERS[ledger];
  return executor
    .execute(
      sql`
        with turn as materialized (
          select pg_try_advisory_xact_lock(hashtextextended(${replayLedgerCleanupLock(ledger)}, 0)) as taken
        )
        delete from ${table}
        where (select taken from turn) and (${identity}) in (
          select ${identity} from ${table}
          where expires_at < ${expiredBefore} order by expires_at limit ${CLEANUP_BATCH}
        )
        returning true as pruned
      `,
      'objects',
    )
    .pipe(
      recoverSqlTransactionError,
      Effect.map((rows) => rows.length),
      Effect.repeat({ while: (pruned) => pruned === CLEANUP_BATCH }),
      Effect.mapError((cause) =>
        Object.defineProperty(
          new GatewayAssertionRedemptionUnavailableError({ reason: 'Expired replay evidence was not removed' }),
          'cause',
          { enumerable: false, value: cause },
        ),
      ),
      Effect.asVoid,
    );
};

/**
 * Cleans one ledger every minute for the lifetime of the scope, apart from every request: a claim never waits for a
 * cleanup or fails with it. A failed or slow one is logged and leaves the evidence for the next minute.
 */
export const startReplayLedgerCleanup = (
  executor: Pick<AuthDatabaseExecutor, 'execute'>,
  ledger: keyof typeof LEDGERS,
) =>
  startGatewayAssertionRedemptionCleanup(`shell-super-app/${ledger}`, RETENTION_SECONDS, (expiredBefore) =>
    pruneReplayLedger(executor, ledger, expiredBefore),
  );
