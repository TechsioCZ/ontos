import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  isDiscoveryRetailProof,
  isDiscoverySubjectProof,
} from '../integration/support/commerce-search-discovery-retail.mts';
import {
  catalog,
  cookie,
  exactSku,
  initialToken,
  journey,
  limitProductIds,
  offlinePassword,
  page,
  retail,
  retailMarketId,
  subjectPage,
  revokedTitle,
  title,
} from './support/commerce-search-discovery-retail.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';

const guestSubject = 'guest:subject';
const lane = randomUUID();
const revision = `${lane}:1:2:0`;

describe('D24 signed-in Retail discovery over the Portal and the public Storefront routes', () => {
  it.effect('rejects an invalid serving revision before sending requests', () =>
    Effect.gen(function* invalidRevision() {
      const { events, run } = journey();
      const error = yield* Effect.flip(run('invalid'));
      expect(error.message).toBe('Discovery: invalid Retail serving revision');
      expect(events).toEqual([]);
    }),
  );

  it.effect(
    'checks subject visibility around disclosure, waits for disclosure evidence, then replays the same session and keeps Guest separate',
    () =>
      Effect.gen(function* ordered() {
        const { events, guest, run } = journey();
        const before = yield* guest;
        expect(before.title.status).toBe(200);
        expect(before.exactSku.body).toContain(catalog.permittedVariant);
        const proof = yield* run(revision);
        expect(isDiscoveryRetailProof(proof, catalog, `${lane}:1:2:1`)).toBe(false);
        expect(
          isDiscoverySubjectProof(proof, catalog, revision, limitProductIds, retailMarketId, retail.profileId),
        ).toBe(true);
        expect(isDiscoverySubjectProof(proof, catalog, revision, limitProductIds, randomUUID(), retail.profileId)).toBe(
          false,
        );
        expect(
          isDiscoverySubjectProof(
            proof,
            catalog,
            revision,
            limitProductIds.toReversed(),
            retailMarketId,
            retail.profileId,
          ),
        ).toBe(false);
        expect(isDiscoverySubjectProof(proof, catalog, revision, limitProductIds, retailMarketId, randomUUID())).toBe(
          false,
        );
        expect(Object.isFrozen(proof)).toBe(true);
        expect(isDiscoveryRetailProof(proof, catalog, revision)).toBe(true);
        expect(isDiscoveryRetailProof(Object.freeze({ ...proof }), catalog, revision)).toBe(false);
        expect(isDiscoveryRetailProof(Object.freeze({}), catalog, revision)).toBe(false);
        expect(isDiscoveryRetailProof(proof, { ...catalog }, revision)).toBe(false);
        expect(events).toStrictEqual([
          'guest:exactSku',
          'guest:title',
          'missing:title',
          'missing:exactSku',
          'portal',
          guestSubject,
          'retail:title',
          'retail:exactSku',
          'retail:subject',
          'disclosure',
          guestSubject,
          'revoke',
          revokedTitle,
          'revoked:exactSku',
          'guest:exactSku',
          'guest:title',
        ]);
      }),
  );

  it.effect('rejects a leaked denied product, wrong rank or inaccurate total on each subject probe', () =>
    Effect.gen(function* wrongSubject() {
      for (const [probe, signed] of [false, true, false].entries()) {
        const expected = subjectPage(signed);
        for (const body of [
          subjectPage(!signed),
          { ...expected, items: expected.items.toReversed() },
          { ...expected, total: signed ? 6 : 5 },
          {
            ...expected,
            items: expected.items.map((item, index) =>
              index === 0 ? { ...item, productId: limitProductIds[1] } : item,
            ),
          },
        ]) {
          let seen = 0;
          const { events, run } = journey((stage, reply) => {
            if (!stage.endsWith(':subject')) {
              return reply;
            }
            seen += 1;
            if (seen === probe + 1) {
              return { ...reply, body };
            }
            return reply;
          });
          yield* Effect.flip(run(revision));
          expect(events.at(-1)).toBe(signed ? 'retail:subject' : guestSubject);
          expect(seen).toBe(probe + 1);
        }
      }
    }),
  );

  it.effect('stops before the next request if disclosure verification or revocation fails', () =>
    Effect.gen(function* stopped() {
      for (const stage of ['disclosure', 'revoke'] as const) {
        const { events, run } = journey(undefined, stage);
        const refusal = yield* Effect.flip(run(revision));
        expect(refusal.message).toBe(stage);
        expect(isDiscoveryRetailProof(refusal, catalog, revision)).toBe(false);
        expect(events.at(-1)).toBe(stage);
      }
    }),
  );

  it.effect('accepts neither a challenge nor an unrelated, absent or empty Portal session', () =>
    Effect.gen(function* noSession() {
      for (const change of [
        { status: 403 },
        { body: { outcome: 'MFA_REQUIRED' } },
        { headers: new Headers() },
        { headers: new Headers({ 'set-cookie': 'other.session_token=opaque' }) },
        { headers: new Headers({ 'set-cookie': 'commerce-portal.session_token=; Max-Age=0' }) },
      ]) {
        const { events, run } = journey((stage, reply) => (stage === 'portal' ? { ...reply, ...change } : reply));
        yield* Effect.flip(run(revision));
        expect(events.at(-1)).toBe('portal');
      }
    }),
  );

  it.effect(
    'rejects Guest fallback, a stale success, a different refusal or a leaking problem on either side of sign-in',
    () =>
      Effect.gen(function* wrongRefusal() {
        for (const target of ['missing:title', 'missing:exactSku', revokedTitle, 'revoked:exactSku']) {
          const changes: readonly ((reply: Reply) => Reply)[] = [
            (reply) => ({ ...reply, body: page(title), status: 200 }),
            (reply) => ({ ...reply, status: 503 }),
            (reply) => ({
              ...reply,
              body: { ...reply.body, code: 'CUSTOMER_SESSION_INVALID' },
            }),
            (reply) => ({
              ...reply,
              body: { ...reply.body, correlationId: randomUUID() },
            }),
            (reply) => ({ ...reply, body: { ...reply.body, detail: cookie } }),
            (reply) => ({ ...reply, body: { ...reply.body, items: [title] } }),
            (reply) => {
              reply.headers.set('www-authenticate', 'Bearer');
              return reply;
            },
            (reply) => {
              reply.headers.set('content-type', 'application/json');
              return reply;
            },
          ];
          for (const change of changes) {
            const { events, run } = journey((stage, reply) => (stage === target ? change(reply) : reply));
            const error = yield* Effect.flip(run(revision));
            expect(events.at(-1)).toBe(target);
            expect(error.message).not.toContain(cookie);
          }
        }
      }),
  );

  it.effect(
    'checks owner identities, complete pages and current Variant preselection for both Retail and final Guest',
    () =>
      Effect.gen(function* wrongListings() {
        for (const actor of ['retail', 'guest']) {
          for (const [question, body] of [
            ['title', page({ ...title, productId: catalog.hidden })],
            ['title', { ...page(title), nextCursor: 'another-page' }],
            ['exactSku', page({ ...exactSku, exactTarget: { kind: 'variant', variantId: catalog.hiddenVariant } })],
            ['exactSku', page({ ...exactSku, matches: [{ code: 'SKU', historical: true, kind: 'code' }] })],
          ] as const) {
            const { run } = journey((stage, reply) => (stage === `${actor}:${question}` ? { ...reply, body } : reply));
            const failure = yield* Effect.flip(run(revision));
            expect(failure.message).not.toContain(catalog.hidden);
            expect(failure.message).not.toContain(catalog.hiddenVariant);
          }
        }
      }),
  );

  it.effect('never includes a private response header or a quoted HTTP failure in diagnostics', () =>
    Effect.gen(function* noLeaks() {
      for (const target of ['portal', 'retail:title', revokedTitle]) {
        const { run } = journey((stage, reply) => (stage === target ? 'offline' : reply));
        const failure = yield* Effect.flip(run(revision));
        expect(failure.message).toBe('Discovery: transport failure');
        expect(failure.cause).toBeUndefined();
      }
      for (const value of [retail.authBindingId, 'offline-storefront', offlinePassword, 'opaque%2Bvalue%3D']) {
        const { run } = journey((stage, reply) => {
          if (stage === 'retail:exactSku') {
            reply.headers.set('x-debug', value);
          }
          return reply;
        });
        expect((yield* Effect.flip(run(revision))).message).toBe('D24 exactSku: private data in public response');
      }
    }),
  );
});

describe('Guest discovery across search enrollment', () => {
  const unavailable = 'unavailable:title';

  it.effect('requires a correlated, retryable SEARCH_UNAVAILABLE without private data before enrollment', () =>
    Effect.gen(function* refusals() {
      const changes: readonly ((reply: Reply) => Reply | 'offline')[] = [
        () => 'offline',
        () => ({
          body: { items: [], sort: 'RELEVANCE', state: 'results' },
          headers: new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() }),
          status: 200,
        }),
        (reply) => ({ ...reply, status: 504 }),
        (reply) => ({ ...reply, body: { ...reply.body, code: 'PRODUCT_DATA_UNAVAILABLE' } }),
        (reply) => ({ ...reply, body: { ...reply.body, items: [] } }),
        (reply) => ({ ...reply, body: { ...reply.body, detail: cookie } }),
        (reply) => ({ ...reply, body: { ...reply.body, correlationId: randomUUID() } }),
        (reply) => ({ ...reply, body: { ...reply.body, retryable: false } }),
        (reply) => {
          reply.headers.set('x-debug', initialToken);
          return reply;
        },
        (reply) => {
          reply.headers.set('set-cookie', cookie);
          return reply;
        },
      ];
      for (const change of changes) {
        const { events, machineGuest } = journey((stage, reply) => (stage === unavailable ? change(reply) : reply));
        const error = yield* Effect.flip(machineGuest(revision));
        expect(events).toStrictEqual(['oauth', unavailable]);
        expect(error.cause).toBeUndefined();
        for (const secret of [cookie, offlinePassword, initialToken, 'offline-machine-key']) {
          expect(String(error)).not.toContain(secret);
        }
      }
    }),
  );

  it.effect('never reuses the initial bearer when fresh credentials are unavailable', () =>
    Effect.gen(function* refresh() {
      let issued = false;
      const { events, machineGuest } = journey((stage, reply) => {
        if (stage === 'oauth') {
          if (issued) {
            return { ...reply, body: { error: 'invalid_client', error_description: initialToken }, status: 401 };
          }
          issued = true;
        }
        return reply;
      });
      const error = yield* Effect.flip(machineGuest(revision));
      expect(events).toStrictEqual(['oauth', unavailable, 'oauth']);
      expect(String(error)).not.toContain(initialToken);
      expect(error.cause).toBeUndefined();
    }),
  );
});
