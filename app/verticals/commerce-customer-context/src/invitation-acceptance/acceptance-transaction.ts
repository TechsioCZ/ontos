import { ActionAuthorizationPreflightDatabase, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect } from 'effect';

import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import type { InvitationAcceptanceTransaction } from './accept-invitation.ts';

const transactionUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new CounterpartyAccessUnavailable({
      code: 'counterparty_access_unavailable',
      reason: 'The invitation acceptance transaction could not be completed',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/**
 * One owner transaction of an acceptance on the vertical's governed connection, in the customer's Tenant and company. The
 * routines verify the scope they were handed; a failed body rolls back everything it wrote.
 *
 * The preflight database commits whatever its body ends in, a failure included, so that a refusal's own writes stay.
 * An acceptance keeps its committed refusals as answers, never as failures, and a failure is rolled back to the savepoint
 * taken before the body: a secret verified for a customer the invitation then refuses does not stay redeemed for them.
 */
export const invitationAcceptanceTransactionFor = Effect.fnUntraced(function* acceptanceTransaction(
  scope: OperationalScope & { readonly legalEntityId: string },
) {
  const database = yield* ActionAuthorizationPreflightDatabase;
  const run: InvitationAcceptanceTransaction = (operation) =>
    database
      .transaction((transaction) => {
        const execute = (statement: SQL) => transaction.execute(statement, 'objects');
        return execute(
          sql`select set_config('ontos.tenant_id', ${scope.tenantId}, true), set_config('ontos.legal_entity_id', ${scope.legalEntityId}, true)`,
        ).pipe(
          Effect.andThen(execute(sql`savepoint invitation_acceptance`)),
          Effect.andThen(
            operation(scopedRoutineInvokerFromTransaction(execute, scope)).pipe(
              Effect.onError(() =>
                execute(sql`rollback to savepoint invitation_acceptance`).pipe(
                  // the body's failure stays the answer; a rollback that failed leaves the transaction aborted
                  Effect.ignore,
                ),
              ),
              // the body's own outcome is carried out of the transaction, so only the transaction's failures map here
              Effect.exit,
            ),
          ),
        );
      })
      .pipe(Effect.mapError(transactionUnavailable), Effect.flatten);
  return run;
});
