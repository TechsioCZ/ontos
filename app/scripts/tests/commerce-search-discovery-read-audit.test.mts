import { randomUUID } from 'node:crypto';
import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { isDiscoveryReadAuditProof } from '../integration/support/commerce-search-discovery-read-audit.mts';
import { runReadAudit } from './support/commerce-search-discovery-read-audit.spec.mts';
import { catalog, journey } from './support/commerce-search-discovery-retail.spec.mts';
import { tenants } from './support/commerce-search-discovery-tenants.spec.mts';

const projectionRevision = `${randomUUID()}:3:6:0`;
const binding = Effect.gen(function* binding() {
  return {
    catalog,
    composition: { revision: 'a'.repeat(64) },
    guestProof: yield* journey().machineGuest(projectionRevision),
    projectionRevision,
    tenants,
  };
});

it.effect(
  'joins both real response correlations to the edge records and requires a separate database observation',
  () =>
    Effect.gen(function* check() {
      const input = yield* binding;
      const proof = yield* runReadAudit(input);
      expect(isDiscoveryReadAuditProof(proof, input)).toBe(true);
      expect(isDiscoveryReadAuditProof({ ...proof }, input)).toBe(false);
      expect(isDiscoveryReadAuditProof(proof, yield* binding)).toBe(false);
      yield* Effect.flip(runReadAudit(input, undefined, Effect.fail(new Error('history changed'))));
    }),
);

it.effect('waits for the final HTTP completion and rejects an incomplete transcript', () =>
  Effect.gen(function* incomplete() {
    const input = yield* binding;
    const pending = yield* runReadAudit(input, (records) => records.join('').slice(0, -1)).pipe(
      Effect.flip,
      Effect.forkChild,
    );
    yield* TestClock.adjust('3 seconds');
    expect((yield* Fiber.join(pending)).message).toBe('D26 Guest: missing or unsafe edge request records');
  }),
);

it.effect('admits only optional, unique and bounded whole-millisecond Guest Search waits', () =>
  Effect.gen(function* searchWaits() {
    const input = yield* binding;
    yield* runReadAudit(input, (records) => records.join('').replaceAll(/ {2}search\w+Millis: \d+,\n/gu, ''));
    yield* runReadAudit(input, (records) =>
      records
        .join('')
        .replace('searchOwnerMillis: 0', 'searchOwnerMillis: 60000')
        .replace('latencyMillis: 0', 'latencyMillis: 60000'),
    );
    for (const field of [
      'searchOwnerMillis: -1',
      'searchOwnerMillis: 0.1',
      'searchOwnerMillis: 01',
      'searchOwnerMillis: 60001',
      'searchOwnerMillis: 0,\n  searchOwnerMillis: 1',
      'searchUnknownMillis: 10',
    ]) {
      yield* Effect.flip(runReadAudit(input, (records) => records.join('').replace('searchOwnerMillis: 0', field)));
    }
  }),
);

it.effect('rejects duplicate, substituted, unrelated or leaking edge output without echoing any content', () =>
  Effect.gen(function* check() {
    const input = yield* binding;
    const secret = 'never-export-this';
    for (const change of [
      (records: readonly string[]) => records.toReversed().join(''),
      (records: readonly string[]) => records.join('').repeat(2),
      (records: readonly string[]) => records.join('').replace(tenants.first.clientId, tenants.second.clientId),
      (records: readonly string[]) => records.join('').replace('status: 200', 'status: 503'),
      (records: readonly string[]) => records.join('').replace('latencyMillis: 0', 'latencyMillis: -1'),
      (records: readonly string[]) => records.join('').replace('commerce-search', 'catalog'),
      (records: readonly string[]) => records.join('').replace('routeKey:', `query: '${secret}',\n  routeKey:`),
      (records: readonly string[]) =>
        records.join('').replace('routeKey:', `queryHash: '${'f'.repeat(64)}',\n  routeKey:`),
      (records: readonly string[]) => records.join('').replace('ontos.request.completed', 'unrelated.event'),
      (records: readonly string[]) => records.join('').replace('#1): ontos.', '#2): ontos.'),
      (records: readonly string[]) => records.join('').replace('product-searches', 'other'),
      (records: readonly string[]) => records.join('').replace("status_code': 200", "status_code': 503"),
      (records: readonly string[]) => records.join('').replace("db.calls': 2", "db.calls': 2.5"),
      (records: readonly string[]) => records.join('').replace("duration_ms': 12.345678", "duration_ms': -1"),
      (records: readonly string[]) => records.join('').replace("db.calls': 2", "db.calls': 1000001"),
      (records: readonly string[]) => records.join('').replace("db.total_ms': 1.25", "db.total_ms': 86400001"),
      (records: readonly string[]) => records.join('').replace("db.total_ms': 1.25", "db.total_ms': Infinity"),
      (records: readonly string[]) =>
        records.join('').replace("'ontos.outcome'", `query: '${secret}',\n  'ontos.outcome'`),
      (records: readonly string[]) =>
        records.join('').replace("'ontos.outcome'", "'ontos.db.calls': 0,\n  'ontos.outcome'"),
      (records: readonly string[]) => `${records.join('')}${secret}`,
    ]) {
      const error = yield* Effect.flip(runReadAudit(input, change));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(tenants.first.clientId);
    }
  }),
);
