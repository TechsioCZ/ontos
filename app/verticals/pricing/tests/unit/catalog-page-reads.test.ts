import { scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { CATALOG_PAGE_VARIANTS } from '@app/pricing-contracts/catalog-page-prices';
import { PriceRefSchema } from '@app/pricing-contracts/resources/price';
import { Deferred, Effect, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { catalogPageReadsForScope } from '../../src/persistence/catalog-page-reads.ts';
import { scope } from './support/alternatives-execution.fixture.ts';
import { unitPriceFixturePriceRef } from './support/unit-price-calculation.fixture.ts';

it.effect('a full page asks one statement, and a page no longer wanted cancels it', () =>
  Effect.gen(function* cancelledPage() {
    const priceRef = yield* Schema.decodeUnknownEffect(PriceRefSchema)(unitPriceFixturePriceRef);
    const started = yield* Deferred.make<boolean>();
    const events: string[] = [];
    const { invoke } = scopedRoutineInvokerFromTransaction(
      () =>
        Effect.gen(function* slowStatement() {
          events.push('started');
          yield* Deferred.succeed(started, true);
          return yield* Effect.never;
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => events.push('cancelled')))),
      scope,
    );
    const { readCurrentQuantityTierSet } = catalogPageReadsForScope({ invoke });
    const page = yield* Effect.forkChild(
      Effect.forEach(
        Array.from({ length: CATALOG_PAGE_VARIANTS }, () => ({ effectiveAt: '2026-01-02T03:04:05.000Z', priceRef })),
        readCurrentQuantityTierSet,
        { concurrency: CATALOG_PAGE_VARIANTS },
      ),
    );
    yield* Deferred.await(started);
    yield* Fiber.interrupt(page);
    expect(events).toEqual(['started', 'cancelled']);
  }),
);
