import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { and, eq } from 'drizzle-orm';
import { Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { acceptanceBundles, commitmentAttempts, committedOrders } from '../../src/db/schema.ts';
import { acceptedOrderColumns, acceptedOrderOf } from '../../src/services/accepted-order-read.ts';
import { directOrderPersistence } from '../../src/services/direct-order-persistence.ts';
import { orderCustomerHistory } from '../../src/services/order-customer-history.ts';
import { directOrderInput } from '../support/direct-order.ts';
import { inScope, orderRecordsLayer } from '../support/order-records-database.ts';
import { moduleActor, verifiedScope } from '../support/verified-gateway-scope.ts';

const actor = moduleActor('commerce-order');
const uuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));
const scopeOf = (tenantId: string, legalEntityId: string) =>
  verifiedScope({ legalEntityId, principalId: actor.principalId, tenantId }, { actor });
const freshScope = Effect.gen(function* freshScope() {
  return scopeOf(yield* uuid, yield* uuid);
});
type Scope = Effect.Success<typeof freshScope>;
type Store = ReturnType<typeof directOrderPersistence>;

const request = <A, E, R>(scope: Scope, work: (store: Store) => Effect.Effect<A, E, R>) =>
  uuid.pipe(
    Effect.flatMap((operationId) => inScope(scope, (tx) => work(directOrderPersistence(tx, { operationId, scope })))),
  );
const history = (scope: Scope) =>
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

it.layer(orderRecordsLayer({ makeTestDatabaseFromClient, makeTestPgClient }), {
  excludeTestServices: true,
  timeout: 120_000,
})((suite) => {
  suite.effect('excludes Guest before paging even after a later purchase on the same profile and rechecks access', () =>
    Effect.gen(function* verifyHistory() {
      const scope = yield* freshScope;
      for (const kind of ['GUEST', 'RETAIL'] as const) {
        const { commit, prepare } = yield* directOrderInput(scope, kind, kind);
        yield* request(scope, (s) => s.prepare(prepare));
        yield* request(scope, (s) => s.record(commit.proofs));
        yield* request(scope, (s) => s.commit(commit));
      }
      const records = (yield* history(scope)).filter((row) => row.bundleVersion === 'order-acceptance-bundle.v2');
      const guest = yield* Effect.fromNullishOr(records.find((row) => row.bundle.purchase.buyer.kind === 'GUEST'));
      const retail = yield* Effect.fromNullishOr(records.find((row) => row.bundle.purchase.buyer.kind === 'RETAIL'));
      const { buyer, legalEntityId, tenantId } = retail.bundle.purchase;
      expect(guest.bundle.purchase.buyer.profileId).toBe(buyer.profileId);
      const observedAt = retail.committedAt;
      let revoked = false;
      const portal = orderCustomerHistory(
        [guest, retail],
        { kind: 'RETAIL', legalEntityId, profileId: buyer.profileId, tenantId },
        'viewer',
        ({ orderRef }) => {
          expect(orderRef).toEqual(retail.orderRef);
          return Effect.succeed(
            revoked
              ? { outcome: 'DENIED' as const }
              : ({
                  evidenceRef: 'binding-decision',
                  observedAt,
                  outcome: 'VISIBLE',
                  scope: 'RETAIL',
                  sourceRevision: '2',
                  state: 'CUSTOMER_VISIBLE',
                } as const),
          );
        },
      );
      for (const denied of [false, true]) {
        revoked = denied;
        for (const view of ['LIST', 'ARCHIVE'] as const) {
          const page = yield* portal.list(view, 0, 1);
          expect(page.count).toBe(denied ? 0 : 1);
          expect(page.items.map((row) => row.orderRef)).toEqual(denied ? [] : [retail.orderRef]);
          expect((yield* portal.list(view, 1, 1)).items).toEqual([]);
        }
        for (const lookup of [
          portal.getForHistoryDetailAuthorization,
          portal.getCustomerFacingDetail,
          portal.getForRepeat,
        ]) {
          expect(yield* lookup(guest.orderRef)).toEqual({ outcome: 'NOT_FOUND' });
          expect((yield* lookup(retail.orderRef)).outcome).toBe(denied ? 'NOT_FOUND' : 'FOUND');
        }
      }
    }),
  );
});
