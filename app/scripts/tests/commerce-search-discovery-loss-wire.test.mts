import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { HttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { verifyDiscoveryLossWire } from '../integration/support/commerce-search-discovery-loss-wire.mts';
import { lossClient, lossInput } from './support/commerce-search-discovery-loss-wire.spec.mts';
import { cookie } from './support/commerce-search-discovery-retail.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';

const reject = Effect.fnUntraced(function* reject(
  status: 200 | 503,
  at: number,
  change: (reply: Reply) => Reply,
  correlations?: Set<string>,
) {
  const { client, count } = lossClient([status], (index, reply) => (index === at ? change(reply) : reply));
  const error = yield* verifyDiscoveryLossWire(lossInput, status, correlations ?? new Set<string>()).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.flip,
  );
  expect(count()).toBe(at + 1);
  for (const secret of ['offline-storefront', cookie, lossInput.catalog.hidden, lossInput.projectionRevision]) {
    expect(String(error)).not.toContain(secret);
  }
});
const header = (name: string, value: string) => (reply: Reply) => {
  reply.headers.set(name, value);
  return reply;
};

describe('D24 discovery loss wire', () => {
  it.effect('checks every Guest surface before loss, through two refusals and after recovery', () =>
    Effect.gen(function* verifiesRecovery() {
      const statuses = [200, 503, 503, 200] as const;
      const { client, count } = lossClient(statuses);
      const correlations = new Set<string>();
      for (const status of statuses) {
        yield* verifyDiscoveryLossWire(lossInput, status, correlations).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
      }
      expect(count()).toBe(12);
      expect(correlations.size).toBe(12);
    }),
  );
  it.effect('refuses a stale successful response during loss', () =>
    Effect.gen(function* refusesStale() {
      const { client, count } = lossClient([200]);
      yield* verifyDiscoveryLossWire(lossInput, 503, new Set()).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.flip,
      );
      expect(count()).toBe(1);
    }),
  );
  it.effect.each([0, 1, 2])('rejects stale, empty or mistyped replies at surface %i', (at) =>
    Effect.gen(function* refusesUntruthful() {
      yield* reject(200, at, (reply) => ({ ...reply, body: { ...reply.body, projectionRevision: 'stale' } }));
      yield* reject(200, at, (reply) => ({ ...reply, body: { state: 'empty_query' } }));
      yield* reject(503, at, (reply) => ({ ...reply, status: 502 }));
      yield* reject(503, at, (reply) => ({ ...reply, body: { ...reply.body, retryable: false } }));
      yield* reject(503, at, (reply) => ({ ...reply, body: { ...reply.body, code: 'SERVICE_UNAVAILABLE' } }));
      yield* reject(503, at, (reply) => ({ ...reply, body: { ...reply.body, correlationId: randomUUID() } }));
    }),
  );
  it.effect('rejects incorrect totals, disabled auxiliaries and missing suggestion groups', () =>
    Effect.gen(function* requiresGroups() {
      yield* reject(200, 0, (reply) => ({ ...reply, body: { ...reply.body, total: 0 } }));
      yield* reject(200, 1, (reply) => ({ ...reply, body: { ...reply.body, content: { state: 'disabled' } } }));
      yield* reject(200, 2, (reply) => ({ ...reply, body: { ...reply.body, groups: [] } }));
    }),
  );
  it.effect('rejects reused correlations, unsafe headers and disclosures without echoing secrets', () =>
    Effect.gen(function* protectsResponses() {
      const stale = randomUUID();
      yield* reject(200, 2, header('x-correlation-id', stale), new Set([stale]));
      for (const status of [200, 503] as const) {
        yield* reject(status, 1, header('cache-control', 'public'));
        yield* reject(status, 1, header('set-cookie', cookie));
        yield* reject(status, 1, header('www-authenticate', 'Basic'));
        yield* reject(status, 1, header('authorization', 'Basic'));
        yield* reject(status, 1, header('x-debug', 'offline-storefront'));
        yield* reject(status, 1, header('x-private', lossInput.projectionRevision));
        yield* reject(status, 1, (reply) => ({ ...reply, body: { ...reply.body, debug: lossInput.catalog.hidden } }));
      }
    }),
  );
});
