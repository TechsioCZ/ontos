import { CommitDirectSchema } from '../../shared/domain/direct-order.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { directOrderPersistence } from '../../src/services/direct-order-persistence.ts';
import { orderDetailRows } from '../../src/services/order-staff-records.ts';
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
it.layer(orderRecordsLayer({ makeTestDatabaseFromClient, makeTestPgClient }), {
  excludeTestServices: true,
  timeout: 120_000,
})((suite) => {
  for (const [basis, payable, tax] of [
    ['NET', '348.51', '49.51'],
    ['GROSS', '332', '47.02'],
  ] as const) {
    suite.effect(`retains mixed VAT, normalized length and a packaged set with ${basis} shipping`, () =>
      Effect.gen(function* mixed() {
        const scope = yield* freshScope;
        const { commit, prepare } = yield* directOrderInput(scope, 'RETAIL', 'mixed', basis);
        expect(yield* request(scope, (s) => s.prepare(prepare))).toMatchObject({ status: 'READY' });
        for (const amountMinor of [20_000, 29_900]) {
          const { payment } = commit.proofs;
          const short = { ...payment, amountMinor, condition: { ...payment.condition, coveredMinor: amountMinor } };
          expect(
            yield* request(scope, (s) => s.record({ ...commit.proofs, payment: short })).pipe(Effect.flip),
          ).toMatchObject({ code: 'order_commitment_conflict' });
        }
        yield* request(scope, (s) => s.record(commit.proofs));
        const purchaseValue = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema.fields.purchaseValue))(
          {
            ...commit.purchaseValue,
            monetaryAmount: { ...commit.purchaseValue.monetaryAmount, amount: '199' },
          },
        );
        expect(yield* request(scope, (s) => s.commit({ ...commit, purchaseValue })).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
        expect(yield* request(scope, (s) => s.outcome(commit.binding))).toMatchObject({ status: 'READY' });
        const { result } = yield* request(scope, (s) => s.commit(commit));
        const detail = (lineId?: string) =>
          inScope(scope, (tx) => orderDetailRows(tx, result.orderRef.resourceId, lineId));
        const rows = yield* detail();
        expect(rows).toMatchObject([
          {
            record: {
              delivery: { shippingCharge: { amount: '99', currency: 'CZK' } },
              lines: [
                {
                  lineId: 'line-1',
                  normalization: { quantity: '125', rule: { id: 'QuantityRule', revision: 2 }, unit: 'cm' },
                  occurrenceId: 'occurrence-1',
                  publishedLineValue: { amount: '100' },
                  quantity: '1.25',
                  taxUnits: [{ ratePercent: '21', unitId: 'unit-0' }],
                  unit: 'm',
                },
                {
                  lineId: 'line-2',
                  occurrenceId: 'occurrence-2',
                  packageOption: {
                    content: { id: 'PackageContent', revision: 2 },
                    option: { id: 'PackageOption', revision: 2 },
                    quantity: '2',
                    unit: 'pcs',
                  },
                  publishedLineValue: { amount: '100' },
                  set: {
                    components: [{ quantity: '0.5', unit: 'm', variant: { id: 'variant-1', revision: 2 } }],
                    composition: { id: 'SetComposition', revision: 2 },
                  },
                  taxUnits: [{ ratePercent: '12', unitId: 'unit-1' }],
                },
              ],
              payable: { amount: payable, currency: 'CZK' },
              purchaseTaxTotal: { amount: tax, currency: 'CZK' },
              purchaseValue: { amount: '200', currency: 'CZK' },
            },
          },
        ]);
        for (const line of rows[0]?.record.lines ?? []) {
          expect((yield* detail(line.lineId))[0]?.record.lines).toEqual([line]);
        }
      }),
    );
  }
  suite.effect('retains a zero-priced delivery with its method and goods VAT', () =>
    Effect.gen(function* free() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope, 'GUEST', 'free', 'free');
      yield* request(scope, (s) => s.prepare(prepare));
      yield* request(scope, (s) => s.record(commit.proofs));
      const { result } = yield* request(scope, (s) => s.commit(commit));
      expect(yield* inScope(scope, (tx) => orderDetailRows(tx, result.orderRef.resourceId))).toMatchObject([
        {
          record: {
            delivery: { method: 'HOME_DELIVERY', shippingCharge: { amount: '0', currency: 'CZK' } },
            payable: { amount: '1210' },
            purchaseTaxTotal: { amount: '210.00' },
          },
        },
      ]);
    }),
  );
});
