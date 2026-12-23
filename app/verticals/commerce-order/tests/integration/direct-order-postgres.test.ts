import { CommitDirectSchema, DirectBindingSchema } from '../../shared/domain/direct-order.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { findPostgresFailure } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Deferred, Effect, Fiber, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { acceptanceBundles, commitmentAttempts, committedOrders } from '../../src/db/schema.ts';
import { acceptedOrderColumns, acceptedOrderOf } from '../../src/services/accepted-order-read.ts';
import { directOrderPersistence } from '../../src/services/direct-order-persistence.ts';
import { orderStaffRecordsOf } from '../../src/services/order-staff-records.ts';
import { directOrderInput } from '../support/direct-order.ts';
import { inScope, OrderRecordsDatabase, orderRecordsLayer } from '../support/order-records-database.ts';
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
const staff = (scope: Scope, id: string) => inScope(scope, (tx) => orderStaffRecordsOf(tx).byId(id));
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
  for (const kind of ['GUEST', 'RETAIL', 'COUNTERPARTY'] as const) {
    suite.effect(`retains the accepted ${kind} purchase across concurrent retries and subsequent reads`, () =>
      Effect.gen(function* retry() {
        const scope = yield* freshScope;
        const { commit, prepare } = yield* directOrderInput(scope, kind);
        const { binding } = prepare;
        const ready = yield* Effect.all(
          [request(scope, (s) => s.prepare(prepare)), request(scope, (s) => s.prepare(prepare))],
          { concurrency: 2 },
        );
        for (const result of ready) {
          expect(result).toMatchObject({ revision: commit.expectedRevision, status: 'READY' });
        }
        yield* request(scope, (s) => s.record(commit.proofs));
        const [left, right] = yield* Effect.all(
          [request(scope, (s) => s.commit(commit)), request(scope, (s) => s.commit(commit))],
          { concurrency: 2 },
        );
        expect(left.first).not.toBe(right.first);
        expect(left.result).toEqual(right.result);
        const { result } = left;
        expect(result.orderNumber).toBe('0000000001');
        expect(yield* request(scope, (s) => s.outcome(binding))).toMatchObject(result);
        yield* request(scope, (s) => s.record(commit.proofs));
        expect(yield* request(scope, (s) => s.close(commit))).toMatchObject(result);
        expect(yield* history(scope)).toMatchObject([
          { bundle: prepare.bundle, orderNumber: result.orderNumber, orderRef: result.orderRef },
        ]);
        const rows = yield* staff(scope, result.orderRef.resourceId);
        expect(rows[0]?.record.lines[0]).not.toHaveProperty('membership');
        expect(rows).toMatchObject([
          {
            legalEntityId: scope.legalEntityId,
            record: {
              invoiceAddress: prepare.bundle.purchase.invoiceRecipient.address,
              lines: [
                {
                  lineId: 'line-1',
                  name: 'Stůl',
                  occurrenceId: 'occurrence-1',
                  publishedLineValue: { amount: '1000', currency: 'CZK' },
                  quantity: '1',
                  unit: 'pcs',
                },
              ],
              number: result.orderNumber,
              orderRef: result.orderRef,
              payable: { amount: '1309', currency: 'CZK' },
              paymentMethod: 'ONLINE_GATEWAY',
              purchaseValue: prepare.bundle.commercial.purchaseValue.monetaryAmount,
              storefrontId: prepare.bundle.purchase.storefrontId,
            },
          },
        ]);
        const { admin } = yield* OrderRecordsDatabase;
        const failure = yield* admin
          .unsafe("update commerce_order.acceptance_bundles set snapshot='{}' where bundle_id=$1", [binding.bundleId])
          .pipe(Effect.flip);
        expect(Option.map(findPostgresFailure(failure), ({ constraint }) => constraint)).toEqual(
          Option.some('order_immutable_commitment_ck'),
        );
        expect(yield* staff(scope, result.orderRef.resourceId)).toEqual(rows);
        expect(yield* history(scope)).toMatchObject([{ bundle: prepare.bundle }]);
      }),
    );
  }

  suite.effect('rejects a conflicting submission and fences a late commit after closure', () =>
    Effect.gen(function* closure() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope);
      yield* request(scope, (s) => s.prepare(prepare));
      const conflict = {
        ...prepare,
        binding: { ...prepare.binding, attemptId: DirectBindingSchema.fields.attemptId.make(yield* uuid) },
      };
      yield* request(scope, (s) => s.prepare(conflict)).pipe(Effect.flip);
      const other = yield* directOrderInput(scope, 'GUEST', 'two');
      yield* request(scope, (s) => s.prepare({ ...prepare, bundle: other.prepare.bundle })).pipe(Effect.flip);
      yield* request(scope, (s) => s.record(commit.proofs));
      expect(yield* request(scope, (s) => s.close(commit))).toMatchObject({ status: 'CLOSED' });
      yield* request(scope, (s) => s.commit(commit)).pipe(Effect.flip);
      expect(yield* request(scope, (s) => s.outcome(prepare.binding))).toMatchObject({ status: 'CLOSED' });
      expect(yield* history(scope)).toEqual([]);
    }),
  );

  suite.effect('refuses missing, substituted and cross-purchase guarantees or an understated value', () =>
    Effect.gen(function* proofIdentity() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope);
      const other = yield* directOrderInput(scope, 'GUEST', 'two');
      yield* request(scope, (s) => s.prepare(prepare));
      yield* request(scope, (s) => s.commit(commit)).pipe(Effect.flip);
      yield* request(scope, (s) => s.record(commit.proofs));
      const replaced = { ...commit.proofs, payment: { ...commit.proofs.payment, amountMinor: 19_900 } };
      const lower = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema.fields.purchaseValue))({
        ...commit.purchaseValue,
        monetaryAmount: { ...commit.purchaseValue.monetaryAmount, amount: '199' },
      });
      for (const changed of [
        { ...commit, proofs: replaced },
        { ...commit, proofs: other.commit.proofs },
        { ...commit, purchaseValue: lower },
      ]) {
        yield* request(scope, (s) => s.commit(changed)).pipe(Effect.flip);
      }
      yield* request(scope, (s) =>
        s.record({
          ...commit.proofs,
          proofSetId: other.commit.proofs.proofSetId,
          requestId: other.commit.proofs.requestId,
        }),
      ).pipe(Effect.flip);
      expect(yield* request(scope, (s) => s.outcome(commit.binding))).toMatchObject({ status: 'READY' });
      expect(yield* history(scope)).toEqual([]);
    }),
  );

  for (const first of ['commit', 'close', 'expire'] as const) {
    suite.effect(`serializes a waiting request when ${first} wins the Attempt lock`, () =>
      Effect.gen(function* interleaving() {
        const scope = yield* freshScope;
        const { admin } = yield* OrderRecordsDatabase;
        yield* TestClock.setTime(1_800_000_000_000);
        const { commit, prepare } = yield* directOrderInput(scope);
        yield* request(scope, (s) => s.prepare(prepare));
        yield* request(scope, (s) => s.record(commit.proofs));
        const locked = yield* Deferred.make<boolean>();
        const release = yield* Deferred.make<boolean>();
        const holding = yield* request(scope, (s) =>
          Effect.gen(function* hold() {
            if (first === 'commit') {
              yield* s.commit(commit);
            } else if (first === 'close') {
              yield* s.close(commit);
            } else {
              yield* s.prepare(prepare);
            }
            yield* Deferred.succeed(locked, true);
            yield* Deferred.await(release);
          }),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(locked);
        const waiting = yield* (
          first === 'commit'
            ? request(scope, (s) => s.close(commit))
            : request(scope, (s) => s.commit(commit)).pipe(Effect.flip)
        ).pipe(Effect.forkChild);
        const blocked = yield* admin
          .unsafe<{ blocked: boolean }>(`select exists(select 1 from pg_stat_activity
          where datname=current_database() and wait_event_type='Lock' and query like '%commitment_attempts%for update%') as blocked`)
          .pipe(Effect.repeat({ times: 1000, until: (rows) => rows[0]?.blocked === true }));
        expect(blocked[0]?.blocked).toBe(true);
        if (first === 'expire') {
          yield* TestClock.adjust('65 seconds');
        }
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(holding);
        const finished = yield* Fiber.join(waiting);
        if (first === 'expire') {
          expect(finished).toMatchObject({ code: 'order_commitment_ineligible' });
        }
        if (first === 'commit') {
          expect(finished).toMatchObject({ status: 'COMMITTED' });
        }
        const outcome = yield* request(scope, (s) => s.outcome(commit.binding));
        expect(outcome.status).toBe({ close: 'CLOSED', commit: 'COMMITTED', expire: 'READY' }[first]);
        expect(yield* history(scope)).toHaveLength(first === 'commit' ? 1 : 0);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }

  suite.effect('rolls back the order and its number before racing two independent purchases', () =>
    Effect.gen(function* rollback() {
      const scope = yield* freshScope;
      const one = yield* directOrderInput(scope);
      const two = yield* directOrderInput(scope, 'GUEST', 'two');
      for (const input of [one, two]) {
        yield* request(scope, (s) => s.prepare(input.prepare));
        yield* request(scope, (s) => s.record(input.commit.proofs));
      }
      const failure = yield* request(scope, (s) =>
        s.commit(one.commit).pipe(Effect.andThen(Effect.fail('rollback'))),
      ).pipe(Effect.flip);
      expect(failure).toBe('rollback');
      expect(yield* history(scope)).toEqual([]);
      expect(yield* request(scope, (s) => s.outcome(one.prepare.binding))).toMatchObject({ status: 'READY' });
      const orders = yield* Effect.forEach([one, two], (input) => request(scope, (s) => s.commit(input.commit)), {
        concurrency: 2,
      });
      expect(orders.map((o) => o.result.orderNumber).toSorted((a, b) => a.localeCompare(b))).toEqual([
        '0000000001',
        '0000000002',
      ]);
      expect(new Set(orders.map((o) => o.result.orderRef.resourceId)).size).toBe(2);
      expect(yield* history(scope)).toHaveLength(2);
    }),
  );

  suite.effect('isolates retries and reads by tenant, seller and guest continuity', () =>
    Effect.gen(function* isolation() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope);
      yield* request(scope, (s) => s.prepare(prepare));
      yield* request(scope, (s) => s.record(commit.proofs));
      const { result } = yield* request(scope, (s) => s.commit(commit));
      // Neither a copied service identity nor the identity of a different verified application is the Gate.
      const fields = {
        legalEntityId: prepare.binding.legalEntityId,
        principalId: actor.principalId,
        tenantId: scope.tenantId,
      };
      for (const impostor of [
        verifiedScope(fields, { verified: false }),
        verifiedScope(fields, { actor: moduleActor('pricing') }),
      ]) {
        yield* request(impostor, (s) => s.outcome(commit.binding)).pipe(Effect.flip);
        yield* request(impostor, (s) => s.commit(commit)).pipe(Effect.flip);
      }
      const foreign = { ...prepare.binding, continuityId: DirectBindingSchema.fields.continuityId.make(yield* uuid) };
      const visible = (caller: Scope, binding: typeof foreign) =>
        request(caller, (s) => s.outcome(binding)).pipe(
          Effect.match({
            onFailure: () => false,
            onSuccess: (outcome) => outcome.status === 'COMMITTED' || 'orderRef' in outcome || 'orderNumber' in outcome,
          }),
        );
      expect(yield* visible(scope, foreign)).toBe(false);
      yield* request(scope, (s) => s.commit({ ...commit, binding: foreign })).pipe(Effect.flip);
      for (const other of [
        scopeOf(yield* uuid, prepare.binding.legalEntityId),
        scopeOf(prepare.binding.tenantId, yield* uuid),
      ]) {
        expect(yield* visible(other, prepare.binding)).toBe(false);
        yield* request(other, (s) => s.commit(commit)).pipe(Effect.flip);
        expect(yield* staff(other, result.orderRef.resourceId)).toEqual([]);
        expect(yield* history(other)).toEqual([]);
      }
    }),
  );
});
