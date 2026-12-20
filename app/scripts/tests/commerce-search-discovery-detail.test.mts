import { randomUUID } from 'node:crypto';

import type { Schema } from 'effect';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryDetailProof } from '../integration/support/commerce-search-discovery-detail.mts';
import {
  discoveryDeniedProduct,
  discoveryExpectedFacts,
  discoveryFormerSku,
  discoveryPrivateFacts,
  discoverySecondCorpus,
} from '../integration/support/commerce-search-discovery-expected.mts';
import { detailJourney, restricted, token, visible } from './support/commerce-search-discovery-detail.spec.mts';
import { catalog, exactSku, page, title } from './support/commerce-search-discovery-retail.spec.mts';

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
  it.effect('never infers a Variant from the title, fixture or sole detail option', () =>
    Effect.gen(function* selection() {
      const items: Schema.JsonObject[] = [
        { ...title, matches: exactSku.matches },
        { ...exactSku, exactTarget: { kind: 'package', packageId: randomUUID(), variantId: catalog.permittedVariant } },
        { ...exactSku, exactTarget: { kind: 'variant', variantId: randomUUID() } },
        { ...exactSku, matches: [...exactSku.matches, ...exactSku.matches] },
        { ...exactSku, name: 'other' },
      ];
      for (const item of items) {
        const { events, run } = detailJourney('revision', (stage, reply) =>
          stage === 'sku' ? { ...reply, body: page(item) } : reply,
        );
        yield* Effect.flip(run);
        expect(events).toStrictEqual(['sku', 'title']);
      }
    }),
  );
  it.effect('stops at a wrong hit, invalid detail, failed revocation or noncanonical refusal', () =>
    Effect.gen(function* stops() {
      for (const [stage, patch] of [
        ['title', { body: page({ ...title, productId: catalog.hidden }) }],
        ['title', { body: page({ ...title, name: 'other' }) }],
        ['visible', { body: { ...visible, name: 'other' } }],
        ['visible', { body: { ...visible, variants: [{ variantId: randomUUID() }] } }],
        ['visible', { body: { ...visible, variants: [] } }],
        ['visible', { body: { ...visible, extra: token } }],
        ['visible', { status: 201 }],
        ['hidden', { body: visible, status: 200 }],
        ['hidden', { status: 403 }],
      ] as const) {
        const { events, run } = detailJourney('revision', (at, reply) =>
          at === stage ? { ...reply, ...patch } : reply,
        );
        yield* Effect.flip(run);

        expect(events.at(-1)).toBe(stage);
      }
      const { events, run } = detailJourney('revision', undefined, new Error(token));
      expect(yield* Effect.flip(run)).toBeInstanceOf(Error);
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
  it.effect('stops at either Search response if a header exposes credentials or hidden facts', () =>
    Effect.gen(function* searchLeaks() {
      for (const target of ['sku', 'title']) {
        for (const fact of [token, catalog.hidden, catalog.hiddenVariant, discoveryPrivateFacts.historicalSku]) {
          for (const [key, value] of [
            [`x-${fact}`, 'opaque'],
            ['x-debug', fact.toUpperCase()],
          ] as const) {
            const { events, run } = detailJourney('revision', (stage, reply) => {
              if (stage === target) {
                reply.headers.set(key, value);
              }
              return reply;
            });
            expect(yield* Effect.flip(run)).toBeInstanceOf(Error);
            expect(events).toStrictEqual(target === 'sku' ? ['sku'] : ['sku', 'title']);
          }
        }
      }
    }),
  );
  it.effect('rejects restricted host facts in every Search and detail response', () =>
    Effect.gen(function* restrictedLeaks() {
      for (const target of ['sku', 'title', 'visible', 'hidden']) {
        for (const fact of [
          ...restricted,
          ...Object.values(discoveryDeniedProduct),
          ...discoverySecondCorpus.products,
          ...discoverySecondCorpus.englishProducts,
        ]) {
          // Fetch header values are ByteStrings; Czech titles outside Latin-1 can only be sent here in JSON.
          for (const location of /[\u0100-\u{10FFFF}]/u.test(fact) ? ['body'] : ['header', 'body']) {
            const { events, run } = detailJourney('revision', (stage, reply) => {
              if (stage !== target) {
                return reply;
              }
              if (location === 'body') {
                return { ...reply, body: { ...reply.body, debug: fact.toUpperCase() } };
              }
              reply.headers.set('x-debug', fact);
              return reply;
            });
            const error = yield* Effect.flip(run);
            expect(error).toBeInstanceOf(Error);

            expect(events.at(-1)).toBe(target);
          }
        }
      }
    }),
  );
  it.effect('rejects the selector from the visible unit in the revoked body', () =>
    Effect.gen(function* revokedUnit() {
      const { run } = detailJourney('revision', (stage, reply) =>
        stage === 'hidden' ? { ...reply, body: { ...reply.body, unitId: visible.variants[0].unitId } } : reply,
      );
      expect(yield* Effect.flip(run)).toBeInstanceOf(Error);
    }),
  );
  it.effect('checks case-folded header names and values against visibility at each GET', () =>
    Effect.gen(function* leaks() {
      for (const target of ['visible', 'hidden']) {
        const denied =
          target === 'hidden'
            ? [
                catalog.permitted,
                catalog.permittedVariant,
                visible.variants[0].unitId,
                discoveryExpectedFacts['guest-czech-mug'][1].intent.permittedSku,
                discoveryFormerSku,
                discoveryExpectedFacts['guest-czech-mug'][1].packageGtin.query,
              ]
            : [];
        for (const fact of [
          token,
          'ontos-customer-session',
          'Bearer',
          'Authorization',
          catalog.hidden,
          catalog.hiddenVariant,
          discoveryPrivateFacts.historicalSku,
          discoveryPrivateFacts.draftQuery,
          ...denied,
        ]) {
          for (const [key, value] of [
            [`x-${fact}`, 'opaque'],
            ['x-debug', fact.toUpperCase()],
          ] as const) {
            const { events, run } = detailJourney('revision', (stage, reply) => {
              if (stage === target) {
                reply.headers.set(key, value);
              }
              return reply;
            });
            expect(yield* Effect.flip(run)).toBeInstanceOf(Error);
            expect(events.at(-1)).toBe(target);
          }
        }
      }
    }),
  );
  it.effect('rejects unsafe headers on both GETs', () =>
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
          expect(error).toBeInstanceOf(Error);
          expect(events.at(-1)).toBe(target);
        }
      }
    }),
  );
});
