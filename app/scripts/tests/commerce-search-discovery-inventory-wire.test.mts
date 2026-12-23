import { randomUUID } from 'node:crypto';
import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';
import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { verifyDiscoveryInventoryWire } from '../integration/support/commerce-search-discovery-loss-wire.mts';
import { lossInput } from './support/commerce-search-discovery-loss-wire.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';
import { discoveryOfferedSorts } from '../integration/support/commerce-search-discovery-expected.mts';

const known = { ...lossInput, knownProductId: randomUUID(), knownVariantId: randomUUID() };
const inventory = { ...known, inventoryProductId: randomUUID(), inventoryVariantId: randomUUID() };
const before = { ...known, phase: 'before' } as const;
const paused = { ...inventory, phase: 'paused' } as const;
const recovered = { ...inventory, phase: 'recovered' } as const;
const hit = (productId: string, variantId: string, name: string) => ({
  exactTarget: { kind: 'variant', variantId },
  link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
  matches: [{ code: 'SKU', historical: false, kind: 'code' }],
  name,
  productId,
});
const oldItem = hit(known.knownProductId, known.knownVariantId, 'Potah stolu');
const newItem = hit(inventory.inventoryProductId, inventory.inventoryVariantId, 'Čajník z litiny');
const results = (...items: Schema.JsonObject[]) => ({
  items,
  sort: 'RELEVANCE',
  sorts: discoveryOfferedSorts,
  state: 'results',
  total: items.length,
});
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const wire = (
  answers: readonly (Schema.JsonObject | undefined)[],
  change: (index: number, reply: Reply) => Reply = (_index, reply) => reply,
) => {
  const seen = new Set<string>();
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const index = seen.size;
      expect(index).toBeLessThan(answers.length);
      expect(url.href).toBe(`${lossInput.d24BaseUrl}/storefront/v1/product-searches`);
      expect(request.method).toBe('POST');
      const { headers } = request;
      expect(headers['authorization']).toBe('Bearer offline-storefront');
      expect(headers['ontos-channel']).toBe('B2C');
      expect(headers['cookie']).toBeUndefined();
      expect(headers['ontos-customer-session']).toBeUndefined();
      expect(headers['content-type']).toBe('application/json');
      const sent = headers['x-correlation-id'] ?? '';
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(sent)).toBe(true);
      expect(seen.has(sent)).toBe(false);
      seen.add(sent);
      const payload = Match.value(request.body).pipe(
        Match.tag('Uint8Array', (encoded) => decode(new TextDecoder().decode(encoded.body))),
        Match.orElse(() => null),
      );
      expect(payload).toStrictEqual({ locale: 'cs-CZ', query: index % 2 === 0 ? 'QUARTZ-OLD-804' : 'QUARTZ-NEW-962' });
      const correlation = randomUUID();
      const answer = answers[index];
      const body = answer ?? (yield* makeStorefrontProblem({ code: 'SEARCH_UNAVAILABLE' }, correlation));
      const reply = change(index, {
        body,
        headers: new Headers({
          'cache-control': 'no-store',
          'content-type': answer === undefined ? 'application/problem+json' : 'application/json',
          'x-correlation-id': correlation,
        }),
        status: answer === undefined ? 503 : 200,
      });
      return HttpClientResponse.fromWeb(request, Response.json(reply.body, reply));
    }),
  );
  return { client, seen };
};
const reject = Effect.fnUntraced(function* reject(
  input: typeof before | typeof paused | typeof recovered,
  answers: readonly (Schema.JsonObject | undefined)[],
  at: number,
  change?: (index: number, reply: Reply) => Reply,
) {
  const { client, seen } = wire(answers, change);
  const failure = yield* verifyDiscoveryInventoryWire(input, new Set()).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.flip,
  );
  expect(seen.size).toBe(at + 1);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toMatch(/^D24 product-searches: HTTP (?:200|503)\b/u);
  expect(failure.message).not.toContain('offline-storefront');
  return failure;
});

describe('D24 inventory wire', () => {
  it.effect('checks both SKUs in order across loss and recovery', () =>
    Effect.gen(function* lifecycle() {
      const { client, seen } = wire([results(oldItem), results(), undefined, undefined, results(), results(newItem)]);
      const correlations = new Set<string>();
      for (const input of [before, paused, recovered]) {
        yield* verifyDiscoveryInventoryWire(input, correlations).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
      }
      expect(seen.size).toBe(6);
      expect(correlations.size).toBe(6);
    }),
  );
  it.effect('does not mistake an unconfigured address consumer for a confirmed missing route', () =>
    reject(recovered, [results(), results({ ...newItem, link: { reason: 'NO_ROUTE', state: 'unavailable' } })], 1),
  );
  it.effect('names what differs in an unexpected answer', () =>
    Effect.gen(function* named() {
      const failure = yield* reject(before, [results()], 0);
      expect(failure.message).toBe(
        'D24 product-searches: HTTP 200: unexpected answer: answer.items.0: expected an object, received missing; ' +
          'answer.total: expected 1, received 0',
      );
    }),
  );
  it.effect('rejects stale inventory, historical matches and wrong targets', () =>
    Effect.gen(function* stale() {
      yield* reject(before, [results()], 0);
      yield* reject(before, [results(oldItem), results(newItem)], 1);
      yield* reject(recovered, [results(oldItem)], 0);
      yield* reject(recovered, [results(), results({ ...newItem, exactTarget: oldItem.exactTarget })], 1);
      yield* reject(
        recovered,
        [results(), results({ ...newItem, matches: [{ code: 'SKU', historical: true, kind: 'code' }] })],
        1,
      );
    }),
  );
  it.effect.each([0, 1])('rejects false availability and disclosures at exchange %i', (at) =>
    Effect.gen(function* unsafe() {
      const unavailable = [undefined, undefined];
      yield* reject(paused, at === 0 ? [results(oldItem)] : [undefined, results()], at);
      yield* reject(paused, unavailable, at, (index, reply) =>
        index === at ? { ...reply, body: { ...reply.body, detail: 'private fault' } } : reply,
      );
      yield* reject(paused, unavailable, at, (index, reply) => {
        if (index === at) {
          reply.headers.set('x-debug', inventory.inventoryVariantId);
        }
        return reply;
      });
      yield* reject(before, [results(oldItem), results()], at, (index, reply) => {
        if (index === at) {
          reply.headers.set('cache-control', 'public');
        }
        return reply;
      });
    }),
  );
});
