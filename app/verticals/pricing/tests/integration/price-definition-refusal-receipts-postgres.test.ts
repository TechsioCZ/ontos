import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import type { OperationalScope } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  recordPriceDefinitionRefusal,
  withPriceDefinitionRefusals,
} from '../../src/persistence/price-definition-refusal-receipts.ts';
import type { PriceDefinitionRefusal } from '../../src/persistence/price-definition-refusal-receipts.ts';

const tenantId = 'e7990000-0000-4000-8000-000000000001';
const legalEntityId = 'e7990000-0000-4000-8000-000000000002';
const principalId = 'e7990000-0000-4000-8000-000000000003';
const actionInvocationId = 'e7990000-0000-4000-8000-000000000004';
const sourceAssertionId = 'e7990000-0000-4000-8000-000000000005';
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: 'e7990000-0000-4000-8000-000000000006',
    authContextRef: 'session:price-definition-refusals',
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'price-definition-refusals',
};
const held: PriceDefinitionRefusal = {
  outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
  reason: 'TARGET_UNRESOLVED',
  sourceAssertionId,
};
const absent = { actionInvocationId, outcome: 'PRICE_ACTION_RESULT_ABSENT' as const };
const conflict = {
  actionInvocationId,
  outcome: 'PRICE_ACTION_RESULT_FOUND' as const,
  result: { outcome: 'CONFLICT' as const, reason: 'EXACT_KEY_ALREADY_BOUND' as const },
};
const reused = {
  actionInvocationId,
  outcome: 'PRICE_ACTION_RESULT_FOUND' as const,
  result: { outcome: 'EFFECTIVE_TIME_INVALID' as const },
};

type Transaction = Parameters<Parameters<TestDatabaseFromClient<typeof coreRelations>['transaction']>[0]>[0];

const enter = (transaction: Transaction, tenant: string, company: string) =>
  transaction.execute(
    sql`select set_config('ontos.tenant_id', ${tenant}, true), set_config('ontos.legal_entity_id', ${company}, true)`,
    'objects',
  );
type Stored = typeof absent | typeof conflict | typeof reused;
/** The recovery of the invocation, over what the Price storage kept of it. */
const lookupIn =
  (scoped: Parameters<typeof withPriceDefinitionRefusals>[0]) =>
  (stored: Stored, principal = principalId) =>
    withPriceDefinitionRefusals(scoped, { actingPrincipalId: principal, tenantId }, () => Effect.succeed(stored))({
      actionInvocationId,
    });

it.live('answers a refused definition from its receipt to its own Principal, Tenant and company only', () =>
  Effect.scoped(
    Effect.gen(function* refusalReceipts() {
      const { runtime: client } = yield* testDatabaseClients;
      const runtime = yield* makeTestDatabaseFromClient(client, coreRelations);
      const rolledBack = yield* runtime
        .transaction((transaction: Transaction) =>
          Effect.gen(function* recordAndRead() {
            yield* enter(transaction, tenantId, legalEntityId);
            const scoped = yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
            const invocation = { actingPrincipalId: principalId, actionInvocationId, legalEntityId, tenantId };
            const lookup = lookupIn(scoped);
            expect(yield* lookup(absent)).toEqual(absent);
            yield* recordPriceDefinitionRefusal(scoped, invocation, held);
            const answer = { actionInvocationId, outcome: 'PRICE_ACTION_RESULT_FOUND', result: held };
            // A conflict the storage kept was answered as held, so its recovery is too. Any other result stands.
            expect(yield* lookup(absent)).toEqual(answer);
            expect(yield* lookup(conflict)).toEqual(answer);
            expect(yield* lookup(reused)).toEqual(reused);
            expect(yield* lookup(absent, sourceAssertionId)).toEqual(absent);
            yield* enter(transaction, tenantId, sourceAssertionId);
            expect(yield* lookup(absent)).toEqual(absent);
            yield* enter(transaction, sourceAssertionId, legalEntityId);
            expect(yield* lookup(absent)).toEqual(absent);
            return yield* Effect.fail('rolled back' as const);
          }),
        )
        .pipe(Effect.flip);
      expect(rolledBack).toBe('rolled back');
    }),
  ),
);
