import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { observeDiscoveryUnservedIdle } from '../integration/support/commerce-search-discovery-runner-cycle.mts';

const unserved = {
  catalog_basis: null,
  idle: true,
  lease_delivery_id: 'holder',
  lease_settlement: 'deferred',
  lease_status: 'pending',
  projection_revision: null,
  request_settlement: 'completed',
  request_status: 'done',
};

it.effect('requires a settled holder and both SQL lane fields null in the same observation', () =>
  Effect.gen(function* observeUnserved() {
    const observations = [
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
    const cycle = yield* observeDiscoveryUnservedIdle(read, 500).pipe(Effect.forkChild);
    yield* TestClock.adjust('400 millis');
    expect(yield* Fiber.join(cycle)).toBeUndefined();
    expect(reads).toBe(5);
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
