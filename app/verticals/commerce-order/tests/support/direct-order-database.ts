import { and, eq } from 'drizzle-orm';
import { Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { acceptanceBundles, commitmentAttempts, committedOrders } from '../../src/db/schema.ts';
import { acceptedOrderColumns, acceptedOrderOf } from '../../src/services/accepted-order-read.ts';
import { directOrderPersistence } from '../../src/services/direct-order-persistence.ts';
import { inScope } from './order-records-database.ts';
import { moduleActor, verifiedScope } from './verified-gateway-scope.ts';

export const actor = moduleActor('commerce-order');
export const uuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));
export const scopeOf = (tenantId: string, legalEntityId: string) =>
  verifiedScope({ legalEntityId, principalId: actor.principalId, tenantId }, { actor });
export const freshScope = Effect.gen(function* freshScope() {
  return scopeOf(yield* uuid, yield* uuid);
});
export type Scope = Effect.Success<typeof freshScope>;
type Store = ReturnType<typeof directOrderPersistence>;

export const request = <A, E, R>(scope: Scope, work: (store: Store) => Effect.Effect<A, E, R>) =>
  uuid.pipe(
    Effect.flatMap((operationId) => inScope(scope, (tx) => work(directOrderPersistence(tx, { operationId, scope })))),
  );
export const history = (scope: Scope) =>
  inScope(scope, (tx) =>
    tx
      .select(acceptedOrderColumns)
      .from(committedOrders)
      .innerJoin(
        commitmentAttempts,
        and(
          eq(committedOrders.tenantId, commitmentAttempts.tenantId),
          eq(committedOrders.legalEntityId, commitmentAttempts.legalEntityId),
          eq(committedOrders.attemptId, commitmentAttempts.attemptId),
        ),
      )
      .innerJoin(
        acceptanceBundles,
        and(
          eq(acceptanceBundles.tenantId, commitmentAttempts.tenantId),
          eq(acceptanceBundles.legalEntityId, commitmentAttempts.legalEntityId),
          eq(acceptanceBundles.bundleId, commitmentAttempts.bundleId),
        ),
      )
      .pipe(Effect.flatMap((rows) => Effect.all(rows.map((row) => acceptedOrderOf(row))))),
  );
