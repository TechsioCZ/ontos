import { OperationContextUnavailable, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { PriceRefSchema } from '@app/pricing-contracts/resources/price';
import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  currentPricingDecisionOwnerStatePerRead,
  openAlternativeQueries,
  tierAuthorityForScope,
} from '../../src/integrations/current-pricing-decision-owner-state.ts';
import { testCompositionRevision } from '../support/owner-gateway-connection.fixture.ts';
import { scope } from './support/alternatives-execution.fixture.ts';
import { unitPriceFixturePriceRef } from './support/unit-price-calculation.fixture.ts';

it.effect('reads the schedule and tiers for one exact Price and instant on the same scoped executor', () =>
  Effect.gen(function* readBoth() {
    const effectiveAt = '2026-01-02T03:04:05.000Z';
    const priceRef = yield* Schema.decodeUnknownEffect(PriceRefSchema)(unitPriceFixturePriceRef);
    const calls: unknown[] = [];
    const priceSchedule = { outcome: 'PRICE_SCHEDULE_ABSENT', priceRef };
    const tierSet = { outcome: 'QUANTITY_TIER_SET_PRICE_ABSENT', priceRef };
    const executor = scopedRoutineInvokerFromTransaction(
      () => Effect.succeed([{ payload: calls.length === 1 ? priceSchedule : tierSet }]),
      scope,
    );
    const read = yield* tierAuthorityForScope(
      {
        invoke: (routine, values) =>
          Effect.suspend(() => {
            calls.push([routine.routineKey, values]);
            return executor.invoke(routine, values);
          }),
      },
      scope,
    );
    expect(yield* read({ effectiveAt, priceRef })).toEqual({ priceSchedule, tierSet });
    expect(calls).toEqual([
      [
        'pricing.read-price-schedule-v1',
        [{ priceRef, trustedOperationAt: DateTime.toDate(DateTime.makeUnsafe(effectiveAt)) }],
      ],
      ['pricing.read-current-quantity-tier-set-v1', [{ effectiveAt, priceRef }]],
    ]);
  }),
);

it.effect(
  'opens one transaction per ready set, preserving each occurrence and excluding questions after dispatch',
  () =>
    Effect.gen(function* readySets() {
      const issued = yield* Deferred.make<boolean>();
      const release = yield* Deferred.make<boolean>();
      const calls: string[][] = [];
      const read = openAlternativeQueries((queries: readonly string[]) =>
        Effect.gen(function* run() {
          calls.push([...queries]);
          const generation = calls.length;
          if (generation === 1) {
            yield* Deferred.succeed(issued, true);
            yield* Deferred.await(release);
          }
          return queries.map((query, index) => `${generation}:${index}:${query}`);
        }),
      );
      const first = yield* Effect.forkChild(Effect.forEach(['a', 'b', 'a', 'c', 'd', 'e'], read, { concurrency: 6 }));
      yield* Deferred.await(issued);
      expect(yield* read('a')).toBe('2:0:a');
      yield* Deferred.succeed(release, true);
      expect(yield* Fiber.join(first)).toEqual(['1:0:a', '1:1:b', '1:2:a', '1:3:c', '1:4:d', '1:5:e']);
      expect(yield* read('a')).toBe('3:0:a');
      expect(calls).toEqual([['a', 'b', 'a', 'c', 'd', 'e'], ['a'], ['a']]);
    }),
);

it.effect('a failed short transaction releases no receipts and never retries its siblings', () =>
  Effect.gen(function* rollback() {
    let transactions = 0;
    const read = openAlternativeQueries((queries: readonly number[]) => {
      transactions += 1;
      return transactions === 1 ? Effect.fail('rolled back') : Effect.succeed(queries);
    });
    const failed = yield* Effect.forEach([1, 2, 3], (query) => Effect.flip(read(query)), { concurrency: 3 });
    expect(failed).toEqual(['rolled back', 'rolled back', 'rolled back']);
    expect(transactions).toBe(1);
    expect(yield* read(1)).toBe(1);
    expect(transactions).toBe(2);
  }),
);

it.effect('only the alternatives port groups siblings and preserves a refused scope for all of them', () =>
  Effect.gen(function* refusedScope() {
    const priceRef = yield* Schema.decodeUnknownEffect(PriceRefSchema)(unitPriceFixturePriceRef);
    const query = { effectiveAt: '2026-01-02T03:04:05.000Z', priceRef };
    const refused = new OperationContextUnavailable({ code: 'operation_context_unavailable', reason: 'Probe only' });
    let transactions = 0;
    const transaction = () =>
      Effect.suspend(() => {
        transactions += 1;
        return Effect.fail(refused);
      });
    const ask = (alternatives: boolean) => {
      const port = currentPricingDecisionOwnerStatePerRead(transaction, scope, testCompositionRevision, alternatives);
      return Effect.forEach([query, query, query], (item) => Effect.flip(port.readTierAuthority(item)), {
        concurrency: 3,
      });
    };
    for (const error of yield* ask(true)) {
      expect(error.cause).toBe(refused);
    }
    expect(transactions).toBe(1);
    yield* ask(false);
    expect(transactions).toBe(4);
  }),
);
