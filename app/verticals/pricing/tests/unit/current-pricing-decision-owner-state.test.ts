import { scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { PriceRefSchema } from '@app/pricing-contracts/resources/price';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { tierAuthorityForScope } from '../../src/integrations/current-pricing-decision-owner-state.ts';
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
