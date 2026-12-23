import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  observeDiscoveryNoticesSettled,
  observeDiscoveryRebuildRetry,
  observeDiscoveryUnservedIdle,
  withDiscoverySellerWakesSettled,
} from '../integration/support/commerce-search-discovery-runner-cycle.mts';

const halfSecond = '500 millis';
const unserved = {
  catalog_basis: null,
  idle: true,
  lease_delivery_id: 'holder',
  lease_settlement: 'deferred',
  lease_status: 'pending',
  projection_revision: null,
  rebuild_pending: false,
  request_settlement: 'completed',
  request_status: 'done',
};

const retry = {
  ...unserved,
  idle: false,
  rebuild_pending: true,
  request_settlement: 'deferred',
  request_status: 'pending',
};

it.effect('requires a settled holder and both SQL lane fields null in the same observation', () =>
  Effect.gen(function* observeUnserved() {
    const observations = [
      retry,
      { ...unserved, idle: false },
      { ...unserved, lease_delivery_id: null },
      { ...unserved, catalog_basis: {} },
      { ...unserved, projection_revision: '00000000-0000-4000-8000-000000000001:2:3:0' },
      unserved,
    ];
    let reads = 0;
    const read = Effect.sync(() => {
      reads += 1;
      return observations.slice(reads - 1, reads);
    });
    const cycle = yield* observeDiscoveryUnservedIdle(read, 600).pipe(Effect.forkChild);
    yield* TestClock.adjust(halfSecond);
    expect(yield* Fiber.join(cycle)).toBeUndefined();
    expect(reads).toBe(6);
  }),
);

it.effect('rejects duplicate and terminal deliveries even when no lane serves', () =>
  Effect.gen(function* rejectInvalid() {
    const duplicate = yield* observeDiscoveryUnservedIdle(Effect.succeed([unserved, unserved]), 500).pipe(Effect.flip);
    expect(duplicate.message).toContain('Discovery runner duplicate');
    const terminal = yield* observeDiscoveryUnservedIdle(
      Effect.succeed([{ ...unserved, request_status: 'dead' }]),
      500,
    ).pipe(Effect.flip);
    expect(terminal.message).toContain('Discovery runner terminal');
  }),
);

it.effect('waits for the same deferred holder, retained rebuild and absent lane in one non-idle observation', () =>
  Effect.gen(function* observeRetry() {
    const observations = [
      { ...retry, idle: true },
      { ...retry, lease_delivery_id: 'other' },
      { ...retry, lease_delivery_id: null },
      { ...retry, request_status: 'processing' },
      { ...retry, lease_status: 'processing' },
      { ...retry, request_settlement: 'completed' },
      { ...retry, lease_settlement: 'unsettled' },
      { ...retry, catalog_basis: {} },
      { ...retry, projection_revision: '00000000-0000-4000-8000-000000000001:2:3:0' },
      { ...retry, rebuild_pending: false },
      retry,
    ];
    let reads = 0;
    const read = Effect.sync(() => {
      reads += 1;
      return observations.slice(reads - 1, reads);
    });
    const cycle = yield* observeDiscoveryRebuildRetry(read, 1100, 'holder').pipe(Effect.forkChild);
    yield* TestClock.adjust('1000 millis');
    expect(yield* Fiber.join(cycle)).toBeUndefined();
    expect(reads).toBe(observations.length);
  }),
);

it.effect('rejects duplicate rebuild deliveries and terminal requests or holders immediately', () =>
  Effect.gen(function* rejectRetry() {
    const duplicate = yield* observeDiscoveryRebuildRetry(Effect.succeed([retry, retry]), 500, 'holder').pipe(
      Effect.flip,
    );
    expect(duplicate.message).toContain('Discovery runner duplicate');
    for (const row of [
      { ...retry, request_status: 'dead' },
      { ...retry, lease_status: 'released' },
    ]) {
      const terminal = yield* observeDiscoveryRebuildRetry(Effect.succeed([row]), 500, 'holder').pipe(Effect.flip);
      expect(terminal.message).toContain('Discovery runner terminal');
    }
  }),
);

it.effect('bounds the retry wait when processing still shows the last deferred attempt', () =>
  Effect.gen(function* retryDeadline() {
    const read = Effect.succeed([{ ...retry, lease_status: 'processing' }]);
    const cycle = yield* observeDiscoveryRebuildRetry(read, 250, 'holder').pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust('250 millis');
    const failure = yield* Fiber.join(cycle);
    expect(failure.message).toContain('Discovery runner deadline');
    expect(failure.message).toContain('lease=processing/deferred');
  }),
);

it.effect('waits until every Search notice of the Tenant settled and the awaited one is done', () =>
  Effect.gen(function* notices() {
    const pending = { awaited: 0, settled_at: 't0', terminal: 0, unsettled: 1 };
    const observations = [
      pending,
      { ...pending, unsettled: 0 },
      { ...pending, awaited: 1, settled_at: 't1', unsettled: 0 },
    ];
    let reads = 0;
    const read = Effect.sync(() => {
      reads += 1;
      return observations.slice(reads - 1, reads);
    });
    const cycle = yield* observeDiscoveryNoticesSettled(read, 500).pipe(Effect.forkChild);
    yield* TestClock.adjust('200 millis');
    expect(yield* Fiber.join(cycle)).toBe('t1');
    expect(reads).toBe(3);
    const terminal = yield* observeDiscoveryNoticesSettled(Effect.succeed([{ ...pending, terminal: 1 }]), 500).pipe(
      Effect.flip,
    );
    expect(terminal.message).toContain('Discovery notice terminal');
    const deadline = yield* observeDiscoveryNoticesSettled(Effect.succeed([pending]), 500).pipe(
      Effect.flip,
      Effect.forkChild,
    );
    yield* TestClock.adjust(halfSecond);
    expect((yield* Fiber.join(deadline)).message).toContain('Discovery notice deadline: unsettled=1, awaited=0');
  }),
);

it.effect('counts the holder idle only once no other wake of the seller is open', () =>
  Effect.gen(function* sellerWakes() {
    const wakes = [
      { open_wakes: 1, terminal_wakes: 0 },
      { open_wakes: 0, terminal_wakes: 0 },
    ];
    let reads = 0;
    const read = withDiscoverySellerWakesSettled(
      Effect.succeed([unserved]),
      Effect.sync(() => {
        reads += 1;
        return wakes.slice(reads - 1, reads);
      }),
    );
    const cycle = yield* observeDiscoveryUnservedIdle(read, 500).pipe(Effect.forkChild);
    yield* TestClock.adjust('100 millis');
    expect(yield* Fiber.join(cycle)).toBeUndefined();
    expect(reads).toBe(2);
    const terminal = yield* observeDiscoveryUnservedIdle(
      withDiscoverySellerWakesSettled(
        Effect.succeed([unserved]),
        Effect.succeed([{ open_wakes: 0, terminal_wakes: 1 }]),
      ),
      500,
    ).pipe(Effect.flip);
    expect(terminal.message).toContain('Discovery seller wake terminal');
    const unreadable = yield* observeDiscoveryUnservedIdle(
      withDiscoverySellerWakesSettled(Effect.succeed([unserved]), Effect.succeed([])),
      500,
    ).pipe(Effect.flip);
    expect(unreadable.message).toContain('Discovery seller wakes unreadable');
    const deadline = yield* observeDiscoveryUnservedIdle(
      withDiscoverySellerWakesSettled(
        Effect.succeed([unserved]),
        Effect.succeed([{ open_wakes: 1, terminal_wakes: 0 }]),
      ),
      500,
    ).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust(halfSecond);
    expect((yield* Fiber.join(deadline)).message).toContain('Discovery runner deadline');
  }),
);
