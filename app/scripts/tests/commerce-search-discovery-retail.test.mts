import { randomUUID } from 'node:crypto';

import { Console as NodeConsole } from 'node:console';
import { Writable } from 'node:stream';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { Console, DateTime, Effect, Logger } from 'effect';
import { TestClock } from 'effect/testing';
import { discoveryQueryCalls } from '../../verticals/commerce-search/src/requirements/query-calls.ts';
import { admitStorefrontRetail } from '../../verticals/commerce-search/src/services/retail-admission.ts';
import type { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  isDiscoveryRetailProof,
  isDiscoverySubjectProof,
} from '../integration/support/commerce-search-discovery-retail.mts';
import {
  catalog,
  cookie,
  exactSku,
  fullSearchPage,
  initialToken,
  journey,
  limitProductIds,
  offlinePassword,
  page,
  privateCatalogIds,
  problem,
  retail,
  retailMarketId,
  retailCursor,
  signedPage,
  subjectPage,
  suggestionsPage,
  revokedTitle,
  title,
} from './support/commerce-search-discovery-retail.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';
import { discoveryOfferedSorts } from '../integration/support/commerce-search-discovery-expected.mts';

const retailTitle = 'retail:title';
const guestQueries = ['guest:exactSku', 'guest:title'] as const;
const missingExactSku = 'missing:exactSku';
const retailExactSku = 'retail:exactSku';
const firstRetailPage = 'retail:first';
const secondRetailPage = 'retail:second';
const revokedSecondPage = 'revoked:second';
const revokedExactSku = 'revoked:exactSku';
const guestSubject = 'guest:subject';
const retailQuestions = ['retail:full', 'retail:suggestions'] as const;
const guestFull = 'guest:full';
const revokedQuestions = ['revoked:full', 'revoked:suggestions'] as const;
/** The route a Full Search or suggestions stage asked, as the journey names it in its diagnostics. */
const routeOf = (stage: string) => stage.slice(stage.indexOf(':') + 1);
/** Suggestions whose Product group names exactly these items, beside the public Categories and Content. */
const suggested = (items: readonly Schema.Json[]) => ({
  groups: [{ group: 'PRODUCTS', items }, ...suggestionsPage(true).groups.slice(1)],
  state: 'suggestions',
});
/** A 200 answer where the edge must refuse. */
const answered = (body: Reply['body']): Reply => ({
  body,
  headers: new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() }),
  status: 200,
});
const lane = randomUUID();
const guardedIds = [lane, ...Object.values(privateCatalogIds)];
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
          ...guestQueries,
          'missing:title',
          missingExactSku,
          'portal',
          guestSubject,
          retailTitle,
          retailExactSku,
          'retail:subject',
          ...retailQuestions,
          guestFull,
          'disclosure',
          guestSubject,
          firstRetailPage,
          secondRetailPage,
          'revoke',
          revokedSecondPage,
          guestSubject,
          revokedTitle,
          revokedExactSku,
          ...revokedQuestions,
          ...guestQueries,
        ]);
      }),
  );

  it.effect('rejects a leaked denied product, wrong rank or inaccurate total on each subject probe', () =>
    Effect.gen(function* wrongSubject() {
      for (const [probe, signed] of [false, true, false, false].entries()) {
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

  it.effect('requires an opaque continuation and exact signed page boundaries before revocation', () =>
    Effect.gen(function* boundaries() {
      const first = { ...signedPage(true), nextCursor: retailCursor };
      const second = signedPage(false);
      for (const [target, bodies] of [
        [
          firstRetailPage,
          [
            signedPage(true),
            { ...first, nextCursor: '' },
            { ...first, nextCursor: 'not-opaque' },
            { ...first, nextCursor: `${retailCursor}_${limitProductIds[1].toUpperCase()}` },
            ...guardedIds.map((id) => ({ ...first, nextCursor: `${retailCursor}_${id.toUpperCase()}` })),
            { ...first, items: second.items },
            { ...first, total: 3 },
          ],
        ],
        [
          secondRetailPage,
          [
            { ...second, items: first.items },
            { ...second, total: 2 },
            { ...second, nextCursor: 'v1.fixture.0123456789abcdef.unneeded' },
            { ...second, items: subjectPage(false).items.slice(3, 5) },
          ],
        ],
      ] as const) {
        for (const body of bodies) {
          const { events, run } = journey((stage, reply) => (stage === target ? { ...reply, body } : reply));
          yield* Effect.flip(run(revision));
          expect(events.at(-1)).toBe(target);
        }
      }
    }),
  );

  it.effect('rejects the previously valid second page after access is revoked', () =>
    Effect.gen(function* stalePage() {
      const { events, run } = journey((stage, reply) =>
        stage === revokedSecondPage
          ? {
              body: signedPage(false),
              headers: new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() }),
              status: 200,
            }
          : reply,
      );
      const error = yield* Effect.flip(run(revision));
      expect(error.message).toBe('D24: expected 403 PROFILE_ACCESS_DENIED');
      expect(events.slice(-3)).toStrictEqual([secondRetailPage, 'revoke', revokedSecondPage]);
    }),
  );

  it.effect('rejects a reflected cursor in all later responses', () =>
    Effect.gen(function* leakedCursor() {
      const first = journey((stage, reply) => {
        if (stage === firstRetailPage) {
          reply.headers.set('x-debug', retailCursor.toUpperCase());
        }
        return reply;
      });
      yield* Effect.flip(first.run(revision));
      expect(first.events.at(-1)).toBe(firstRetailPage);
      const denied = journey((stage, reply) => {
        if (stage === revokedSecondPage) {
          reply.headers.set('x-debug', limitProductIds[1].toUpperCase());
        }
        return reply;
      });
      expect((yield* Effect.flip(denied.run(revision))).message).toBe('D24 subject: private data in public response');
      expect(denied.events.at(-1)).toBe(revokedSecondPage);
      for (const target of [
        secondRetailPage,
        revokedSecondPage,
        guestSubject,
        revokedTitle,
        revokedExactSku,
        ...guestQueries,
      ]) {
        for (const header of [true, false]) {
          const { events, run } = journey((stage, reply, afterFirst) => {
            if (!afterFirst || stage !== target) {
              return reply;
            }
            if (!header) {
              return { ...reply, body: { ...reply.body, debug: retailCursor.toUpperCase() } };
            }
            reply.headers.set('x-debug', retailCursor.toUpperCase());
            return reply;
          });
          const error = yield* Effect.flip(run(revision));
          expect(events.at(-1)).toBe(target);
          expect(error.message).toMatch(/^D24 (?:subject|title|exactSku): private data in public response$/u);
          expect(error.cause).toBeUndefined();
        }
      }
      for (const target of revokedQuestions) {
        for (const header of [true, false]) {
          const { events, run } = journey((stage, reply, afterFirst) => {
            if (!afterFirst || stage !== target) {
              return reply;
            }
            if (!header) {
              return { ...reply, body: { ...reply.body, debug: retailCursor.toUpperCase() } };
            }
            reply.headers.set('x-debug', retailCursor.toUpperCase());
            return reply;
          });
          const error = yield* Effect.flip(run(revision));
          expect(events.at(-1)).toBe(target);
          expect(error.message).toBe(`D24 Retail ${routeOf(target)}: private data or caching in the response`);
          expect(error.cause).toBeUndefined();
        }
      }
    }),
  );

  it.effect('rejects a Full Search or suggestions answer outside the shopper range, a Guest answer or a price', () =>
    Effect.gen(function* wrongRange() {
      const [, excluded] = limitProductIds;
      const price = {
        amount: '199.00',
        currencyCode: 'CZK',
        outcome: 'PRICED',
        quantity: '1',
        variantId: randomUUID(),
      };
      const own = fullSearchPage(true);
      const replaced = (productId: string) =>
        own.products.items.map((item, index) => (index === 0 ? { ...item, productId } : item));
      const priced = own.products.items.map((item, index) => (index === 0 ? { ...item, prices: [price] } : item));
      for (const [target, message, bodies] of [
        [
          'retail:full',
          "D24 Retail full: expected exactly the shopper's own range",
          [
            fullSearchPage(false),
            { ...own, products: { items: replaced(excluded), total: 5 } },
            { ...own, products: { items: replaced(catalog.hidden), total: 5 } },
            { ...own, products: { items: own.products.items.slice(1), total: 4 } },
            { ...own, products: { items: priced, total: 5 } },
            { ...own, pricing: { state: 'priced' } },
          ],
        ],
        [
          'retail:suggestions',
          "D24 Retail suggestions: expected exactly the shopper's own range",
          [
            suggestionsPage(false),
            suggested(replaced(excluded)),
            suggested(replaced(catalog.hidden)),
            suggested([]),
            suggested(priced),
            { ...suggestionsPage(true), pricing: { state: 'priced' } },
          ],
        ],
        [guestFull, 'D24 Guest full: expected the public corpus', [fullSearchPage(true)]],
      ] as const) {
        for (const body of bodies) {
          const { events, run } = journey((stage, reply) => (stage === target ? { ...reply, body } : reply));
          const error = yield* Effect.flip(run(revision));
          expect(error.message).toBe(message);
          expect(events.at(-1)).toBe(target);
        }
      }
    }),
  );

  it.effect('requires PROFILE_ACCESS_DENIED on Full Search and suggestions after revocation, never an answer', () =>
    Effect.gen(function* revokedQuestionRefusal() {
      for (const target of revokedQuestions) {
        const route = routeOf(target);
        const answer = route === 'full' ? fullSearchPage : suggestionsPage;
        const changes: readonly ((reply: Reply) => Reply)[] = [
          () => answered(answer(false)),
          () => answered(answer(true)),
          (reply) => ({ ...reply, body: { ...reply.body, code: 'STOREFRONT_NOT_PERMITTED' } }),
          (reply) => ({ ...reply, status: 401 }),
          (reply) => ({ ...reply, status: 503 }),
          (reply) => ({ ...reply, body: { ...reply.body, detail: limitProductIds[0] } }),
          (reply) => ({ ...reply, body: { ...reply.body, items: [] } }),
          (reply) => {
            reply.headers.set('content-type', 'application/json');
            return reply;
          },
        ];
        for (const change of changes) {
          const { events, run } = journey((stage, reply) => (stage === target ? change(reply) : reply));
          const error = yield* Effect.flip(run(revision));
          expect(error.message).toBe(`D24 Retail ${route}: expected 403 PROFILE_ACCESS_DENIED after revocation`);
          expect(events.at(-1)).toBe(target);
        }
      }
    }),
  );

  it.effect('keeps Full Search and suggestions uncached and free of private data, and quotes no HTTP failure', () =>
    Effect.gen(function* questionLeaks() {
      for (const target of [...retailQuestions, guestFull, ...revokedQuestions]) {
        const leaked = `D24 Retail ${routeOf(target)}: private data or caching in the response`;
        const changes: ((reply: Reply) => Reply)[] = [
          (reply) => {
            reply.headers.delete('cache-control');
            return reply;
          },
          (reply) => {
            reply.headers.set('set-cookie', cookie);
            return reply;
          },
          ...[...guardedIds, limitProductIds[0]].map((id) => (reply: Reply) => {
            reply.headers.set('x-debug', id.toUpperCase());
            return reply;
          }),
        ];
        if (target !== guestFull) {
          changes.push(
            ...[retail.profileId, retail.principalId, cookie].map((value) => (reply: Reply) => ({
              ...reply,
              body: { ...reply.body, debug: value.toUpperCase() },
            })),
          );
        }
        for (const change of changes) {
          const { events, run } = journey((stage, reply) => (stage === target ? change(reply) : reply));
          const error = yield* Effect.flip(run(revision));
          expect(error.message).toBe(leaked);
          expect(events.at(-1)).toBe(target);
        }
        const { events, run } = journey((stage, reply) => (stage === target ? 'offline' : reply));
        const failure = yield* Effect.flip(run(revision));
        expect(failure.message).toBe('Discovery Retail questions: transport failure');
        expect(failure.cause).toBeUndefined();
        expect(events.at(-1)).toBe(target);
      }
    }),
  );

  it.effect('reads a governed Retail admission refusal from the runtime console without provider data', () =>
    Effect.gen(function* admissionDiagnostic() {
      const refusal = yield* problem('SEARCH_UNAVAILABLE');
      const scope = trustVerifiedGatewayPrincipalContext(
        {
          authBindingId: randomUUID(),
          authContextRef: 'unit:shop',
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'api_key',
          correlationId: refusal.body.correlationId,
          legalEntityId: randomUUID(),
          principalId: randomUUID(),
          tenantId: randomUUID(),
          trustedStorefrontId: 'shop-cz',
        },
        'a'.repeat(64),
        undefined,
        { appId: 'commerce-storefront-api', buildMarker: 'test', principalId: randomUUID() },
      );
      const { call } = makeExecutionStandIn(discoveryQueryCalls('commerce.search.api.storefront-product-search'), {
        answers: { signedIn: () => Effect.succeed({ _tag: 'Unavailable', reason: cookie, retryable: true } as const) },
        operationAt: yield* DateTime.now,
        services: () => ({}),
      });
      const lines: string[] = [];
      const output = new NodeConsole(
        new Writable({
          write(chunk: Buffer, _encoding, done) {
            lines.push(chunk.toString());
            done();
          },
        }),
      );
      const failed = yield* admitStorefrontRetail(
        'cs-CZ',
        { discoveryProof: initialToken, marketId: retailMarketId },
        { call, scope },
      ).pipe(
        Effect.flip,
        Effect.provide(Logger.layer(redactingRuntimeLoggers)),
        Effect.provideService(Console.Console, output),
      );
      expect(failed).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
      const transcript = lines.join('\n');
      for (const secret of [cookie, initialToken, scope.tenantId, scope.principalId]) {
        expect(transcript).not.toContain(secret);
      }
      const { run } = journey(
        (stage, reply) => (stage === retailTitle ? refusal : reply),
        undefined,
        Effect.succeed(transcript),
      );
      const error = yield* Effect.flip(run(revision));
      expect(error.message).toMatch(/Search stages: RetailAdmissionUnavailable\)$/u);
    }),
  );

  it.effect('renews only the storefront bearer before a late metric read without replaying the request', () =>
    Effect.gen(function* renew() {
      const { events, run } = journey(undefined, undefined, undefined, yield* problem('PRODUCT_DATA_UNAVAILABLE'));
      const error = yield* Effect.flip(run(revision, TestClock.adjust('290 seconds')));
      expect(error.message).toContain('HTTP 503 (PRODUCT_DATA_UNAVAILABLE');
      expect(events.filter((event) => ['oauth', 'portal', 'metric'].includes(event))).toEqual([
        'oauth',
        'portal',
        'oauth',
        'metric',
      ]);
    }),
  );
  it.effect('stops before the metric read when the storefront credential cannot be renewed', () =>
    Effect.gen(function* refused() {
      let issued = false;
      const { events, run } = journey(
        (stage, reply) => {
          if (stage === 'oauth') {
            if (issued) {
              return 'offline';
            }
            issued = true;
          }
          return reply;
        },
        undefined,
        undefined,
        yield* problem('PRODUCT_DATA_UNAVAILABLE'),
      );
      const error = yield* Effect.flip(run(revision, TestClock.adjust('5 minutes')));
      expect(error.message).toBe('D24: Storefront Client token unavailable');
      expect(events.at(-1)).toBe('oauth');
      expect(events).not.toContain('metric');
    }),
  );
  it.effect('identifies the failed metric request without exposing owner text', () =>
    Effect.gen(function* metricFailure() {
      const refusal = yield* problem('SEARCH_UNAVAILABLE');
      const marker = `storefront-read-failure ${refusal.body.correlationId}`;
      const { run } = journey(
        undefined,
        undefined,
        Effect.succeed(`${marker} RetailPricingOwnerUnavailable ${cookie}\n${marker} PagePricingUnavailable`),
        refusal,
      );
      const error = yield* Effect.flip(run(revision));
      expect(error.message).toMatch(
        /^D24 metrics matching PRICE_ASC capped=true stock=false: expected a JSON listing, HTTP 503 \(SEARCH_UNAVAILABLE, Retry-After absent, \d+ms, Search stages: RetailPricingOwnerUnavailable \(trailing data\), PagePricingUnavailable\)$/u,
      );
    }),
  );
  it.effect('checks the signed stock roster without pricing or a stock filter', () =>
    Effect.gen(function* stockFailure() {
      const { events, run } = journey(
        undefined,
        undefined,
        undefined,
        yield* problem('PRODUCT_DATA_UNAVAILABLE'),
        true,
      );
      const error = yield* Effect.flip(run(revision));
      expect(events.at(-1)).toBe('stock-only');
      expect(error.message).toContain('D24 stock only: expected a JSON listing, HTTP 503 (PRODUCT_DATA_UNAVAILABLE');
      expect(error.message).not.toContain(cookie);
    }),
  );
  it.effect('never retries a refused combined request as a stock-only listing', () =>
    Effect.gen(function* combinedFailure() {
      const { events, run } = journey(undefined, undefined, undefined, yield* problem('PRODUCT_DATA_UNAVAILABLE'));
      const error = yield* Effect.flip(run(revision));
      expect(events.at(-1)).toBe('metric');
      expect(events).not.toContain('stock-only');
      expect(error.message).toContain('HTTP 503 (PRODUCT_DATA_UNAVAILABLE, Retry-After absent)');
      expect(error.message).not.toContain(cookie);
    }),
  );
  it.effect('recognizes a correlated owner timeout without treating it as an accepted listing', () =>
    Effect.gen(function* metricTimeout() {
      const timeout = yield* problem('OWNER_SERVICE_TIMEOUT');
      const { run } = journey(undefined, undefined, undefined, timeout);
      const error = yield* Effect.flip(run(revision));
      expect(error.message).toContain('HTTP 504 (OWNER_SERVICE_TIMEOUT, Retry-After absent)');
    }),
  );
  it.effect('reports only correlated, safe Search stages when Retail is unavailable', () =>
    Effect.gen(function* unavailable() {
      const refusal = yield* problem('SEARCH_UNAVAILABLE');
      const marker = `storefront-read-failure ${refusal.body.correlationId}`;
      const transcript = [
        `storefront-read-failure ${randomUUID()} CatalogStale`,
        `[12:00:00.123] WARN (#3): ${marker} WithdrawalCompleteInput`,
        `${marker} GuestNotCurrent`,
        `${marker} GuestCallerNotAdmitted`,
        `${marker} GuestInvalidAnswer`,
        `${marker} GuestProviderUnreachable`,
        `${marker} QueryProjectionUnavailable ${cookie}`,
        `${marker} CorePageDecode`,
        `${marker} ${cookie}`,
        `${marker} CoreUnavailable`,
      ].join('\n');
      const { run } = journey(
        (stage, reply) => (stage === retailTitle ? refusal : reply),
        undefined,
        Effect.succeed(transcript),
      );
      const error = yield* Effect.flip(run(revision));
      expect(error.message).toMatch(
        /^D24 Retail title: expected a JSON listing, HTTP 503 \(SEARCH_UNAVAILABLE, Retry-After absent, \d+ms, Search stages: WithdrawalCompleteInput, GuestNotCurrent, GuestCallerNotAdmitted, GuestInvalidAnswer, GuestProviderUnreachable, QueryProjectionUnavailable \(trailing data\), CorePageDecode, other, CoreUnavailable\)$/u,
      );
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
        for (const target of ['missing:title', missingExactSku, revokedTitle, revokedExactSku]) {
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
      for (const target of ['portal', retailTitle, revokedTitle]) {
        const { run } = journey((stage, reply) => (stage === target ? 'offline' : reply));
        const failure = yield* Effect.flip(run(revision));
        expect(failure.message).toBe('Discovery: transport failure');
        expect(failure.cause).toBeUndefined();
      }
      for (const target of [missingExactSku, retailExactSku, ...guestQueries]) {
        for (const id of guardedIds) {
          const { events, run } = journey((stage, reply) => {
            if (stage === target) {
              reply.headers.set('x-debug', id.toUpperCase());
            }
            return reply;
          });
          expect((yield* Effect.flip(run(revision))).message).toMatch(
            /^D24 (?:title|exactSku): private data in public response$/u,
          );
          expect(events.at(-1)).toBe(target);
        }
      }
      for (const value of [retail.authBindingId, 'offline-storefront', offlinePassword, 'opaque%2Bvalue%3D']) {
        const { run } = journey((stage, reply) => {
          if (stage === retailExactSku) {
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
          body: { items: [], sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' },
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
