import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryDetailProof } from '../integration/support/commerce-search-discovery-detail.mts';
import { detailJourney, token, visible } from './support/commerce-search-discovery-detail.spec.mts';
import { catalog, page, title } from './support/commerce-search-discovery-retail.spec.mts';

describe('D24 Guest detail rechecks visibility independently of Search', () => {
  it.effect('replays the hit without another Search and binds proof to the catalog and revision', () =>
    Effect.gen(function* replay() {
      const { events, run } = detailJourney('revision');
      const proof = yield* run;
      expect(events).toStrictEqual(['sku', 'title', 'visible', 'revoke', 'hidden']);
      expect(Object.isFrozen(proof)).toBe(true);
      expect(isDiscoveryDetailProof(proof, catalog, 'revision')).toBe(true);
      expect(isDiscoveryDetailProof({ ...proof }, catalog, 'revision')).toBe(false);
      expect(isDiscoveryDetailProof(proof, { ...catalog }, 'revision')).toBe(false);
      expect(isDiscoveryDetailProof(proof, catalog, 'other')).toBe(false);
    }),
  );
  it.effect('stops at a wrong hit, invalid detail, failed revocation or noncanonical refusal', () =>
    Effect.gen(function* stops() {
      for (const [stage, patch] of [
        ['title', { body: page({ ...title, productId: catalog.hidden }) }],
        ['visible', { body: { ...visible, variants: [] } }],
        ['visible', { body: { ...visible, extra: token } }],
        ['visible', { status: 201 }],
        ['hidden', { body: visible, status: 200 }],
        ['hidden', { status: 403 }],
      ] as const) {
        const { events, run } = detailJourney('revision', (at, reply) =>
          at === stage ? { ...reply, ...patch } : reply,
        );
        const error = yield* Effect.flip(run);
        expect(error.message).not.toContain(token);
        expect(events.at(-1)).toBe(stage);
      }
      const { events, run } = detailJourney('revision', undefined, true);
      expect((yield* Effect.flip(run)).message).not.toContain(token);
      expect(events.at(-1)).toBe('revoke');
      for (const field of [
        { code: 'INVALID_REQUEST' },
        { correlationId: randomUUID() },
        { detail: 'other' },
        { private: true },
      ]) {
        yield* Effect.flip(
          detailJourney('revision', (stage, reply) =>
            stage === 'hidden' ? { ...reply, body: { ...reply.body, ...field } } : reply,
          ).run,
        );
      }
    }),
  );
  it.effect('rejects unsafe headers on both GETs without echoing private data', () =>
    Effect.gen(function* unsafe() {
      for (const target of ['visible', 'hidden']) {
        for (const [key, value] of Object.entries({
          'cache-control': 'public',
          'content-type': 'text/plain',
          'set-cookie': 'session=opaque',
          'x-correlation-id': randomUUID(),
          'x-hidden': catalog.hidden,
          'x-private': token,
        })) {
          const { events, run } = detailJourney('revision', (stage, reply) => {
            if (stage === target) {
              reply.headers.set(key, value);
            }
            return reply;
          });
          const error = yield* Effect.flip(run);
          expect(error.message).not.toContain(value);
          expect(events.at(-1)).toBe(target);
        }
      }
    }),
  );
});
