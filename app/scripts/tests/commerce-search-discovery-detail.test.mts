import { randomUUID } from 'node:crypto';

import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryDetailProof } from '../integration/support/commerce-search-discovery-detail.mts';
import {
  discoveryDeniedProduct,
  discoveryExpectedFacts,
  discoveryFormerSku,
  discoveryPrivateFacts,
  discoverySecondCorpus,
} from '../integration/support/commerce-search-discovery-expected.mts';
import { decodeDiscoveryOwnerResponse } from '../integration/support/commerce-search-discovery-owner-facts.mts';
import { detailJourney, restricted, token, visible } from './support/commerce-search-discovery-detail.spec.mts';
import { catalog, exactSku, page, title } from './support/commerce-search-discovery-retail.spec.mts';

const afterRevocation = 'after revocation';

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
        const error = yield* Effect.flip(run);
        expect(error.message).not.toContain(token);
        expect(events.at(-1)).toBe(stage);
      }
      const { events, run } = detailJourney('revision', undefined, new Error(token));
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
  it.effect('retains only the original owner diagnostic, never a forged or mutated message', () =>
    Effect.gen(function* ownerDiagnostic() {
      const body = {
        _tag: 'CreateRuleActionForbiddenProblem',
        code: 'action_permission_denied',
        detail: token,
        status: 403,
        title: 'Forbidden',
        type: 'about:blank',
      };
      const expected =
        'Discovery fixture create-rule: HTTP 403 (CreateRuleActionForbiddenProblem/action_permission_denied)';
      for (const [problem, message] of [
        [body, expected],
        [{ ...body, code: token }, 'Discovery fixture create-rule: HTTP 403 (unknown problem)'],
      ] as const) {
        const owner = yield* Effect.flip(
          decodeDiscoveryOwnerResponse('create-rule', Response.json(problem, { status: 403 }), Schema.Unknown),
        );
        owner.message = token;
        const error = yield* Effect.flip(detailJourney('revision', undefined, owner).run);
        expect(error.message).toBe(message);
        expect(error).not.toBe(owner);
      }
      const forged = yield* Effect.flip(detailJourney('revision', undefined, new Error(expected)).run);
      expect(forged.message).toBe('D24 Guest: visibility revocation failed');
    }),
  );
  it.effect('reports only catalogue codes and numeric statuses on the failing GET', () =>
    Effect.gen(function* statuses() {
      for (const [target, stage, expected] of [
        ['visible', 'visible', 200],
        ['hidden', afterRevocation, 404],
      ] as const) {
        for (const code of [
          'PRODUCT_NOT_FOUND_OR_VISIBLE',
          'constructor',
          '__proto__',
          `${token}/${catalog.permitted}?marketId=private`,
        ]) {
          const { run } = detailJourney('revision', (at, reply) =>
            at === target ? { ...reply, body: { code, detail: token }, status: 503 } : reply,
          );
          const suffix = code === 'PRODUCT_NOT_FOUND_OR_VISIBLE' ? ' (PRODUCT_NOT_FOUND_OR_VISIBLE)' : '';
          expect((yield* Effect.flip(run)).message).toBe(
            `D24 Guest Product detail ${stage}: expected HTTP ${expected}, received HTTP 503${suffix}`,
          );
        }
      }
    }),
  );
  it.effect('distinguishes body assertions from privacy and owner failures', () =>
    Effect.gen(function* diagnostics() {
      for (const [target, body, reason] of [
        ['visible', { ...visible, variants: [] }, 'visible: product body mismatch'],
        ['hidden', { detail: 'private owner response' }, 'after revocation: refusal body mismatch'],
        ['visible', { extra: token }, 'visible: privacy violation'],
      ] as const) {
        const { run } = detailJourney('revision', (at, reply) => (at === target ? { ...reply, body } : reply));
        expect((yield* Effect.flip(run)).message).toBe(`D24 Guest Product detail ${reason}`);
      }
      expect((yield* Effect.flip(detailJourney('revision', undefined, new Error(token)).run)).message).toBe(
        'D24 Guest: visibility revocation failed',
      );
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
            const question = target === 'sku' ? 'exactSku' : 'title';
            expect((yield* Effect.flip(run)).message).toBe(`D24 ${question}: private data in public response`);
            expect(events).toStrictEqual(target === 'sku' ? ['sku'] : ['sku', 'title']);
          }
        }
      }
    }),
  );
  it.effect('rejects restricted host facts in every Search and detail response without echoing them', () =>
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
            expect(error.message).toMatch(/: (?:private data in public response|privacy violation)$/u);
            expect(error.message).not.toContain(fact);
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
      expect((yield* Effect.flip(run)).message).toBe('D24 Guest Product detail after revocation: privacy violation');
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
            const phase = target === 'visible' ? 'visible' : afterRevocation;
            expect((yield* Effect.flip(run)).message).toBe(`D24 Guest Product detail ${phase}: privacy violation`);
            expect(events.at(-1)).toBe(target);
          }
        }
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
          const phase = target === 'visible' ? 'visible' : afterRevocation;
          let reason = 'invalid response headers';
          if (key === 'x-correlation-id') {
            reason = 'correlation mismatch';
          } else if (key.startsWith('x-')) {
            reason = 'privacy violation';
          }
          expect(error.message).toBe(`D24 Guest Product detail ${phase}: ${reason}`);
          expect(events.at(-1)).toBe(target);
        }
      }
    }),
  );
});
