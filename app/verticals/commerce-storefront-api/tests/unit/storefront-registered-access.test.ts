import { Effect, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { storefrontPreflightAnswer } from '../../api/ingress/channel-cors.ts';
import { STOREFRONT_ORIGIN, client, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { OwnerRequest, Owners } from './storefront-wire-edge.ts';

/*
 * Storefront access is allowlisted by the Storefront Registry registration (ADR-0039): a browser origin the application
 * revision lists is admitted with CORS headers, any other is refused before an owner is asked; the Current Markets and
 * the visitor's enrollment are answered by their owners.
 */

const { tenantId } = client;
const sellerId = client.sellingLegalEntityId;
const attemptId = '99999999-9999-4999-8999-999999999999';
const czech = '11111111-1111-4111-8111-111111111111';
const slovak = '22222222-2222-4222-8222-222222222222';

const tuple = (marketId: string) => ({
  channel: 'B2C',
  marketRef: { resourceId: marketId },
  sellingLegalEntityRef: { resourceId: sellerId },
});

const definition = (marketId: string, marketCode: string, supportedLocales: readonly string[]) => ({
  lifecycle: 'ACTIVE',
  marketCode,
  marketRef: { resourceId: marketId },
  supportedLocales,
  validity: { from: '2026-01-01T00:00:00.000Z' },
});

/** Customer Context's display context of a visitor in the Czech Market. */
const issuedContext = {
  channelId: 'B2C',
  currencyCode: 'CZK',
  marketContextRef: 'sealed-market-context',
  marketId: czech,
  operationTime: '2026-12-10T10:00:00.000Z',
  outcome: 'ISSUED',
  sellingLegalEntityId: sellerId,
  validUntil: '2026-12-10T10:15:00.000Z',
};

const owners: Owners = ({ body, pathname }) => {
  if (pathname.endsWith('/reads/market-bootstrap-resolution')) {
    return json(200, {
      eligibleMarketResponse: {
        markets: [definition(czech, 'CZ', ['cs-CZ', 'en-GB']), definition(slovak, 'SK', ['sk-SK'])],
        outcome: 'ELIGIBLE_MARKET_TUPLES',
        tuples: [tuple(slovak), tuple(czech), tuple(czech)],
      },
      marketResolution: { choices: [tuple(czech), tuple(slovak)], outcome: 'MARKET_SELECTION_REQUIRED' },
    });
  }
  if (pathname.endsWith('/reads/storefront-purchasing-context')) {
    // Slovakia has no Current Purchase Currency yet.
    return JSON.stringify(body).includes(czech)
      ? json(200, issuedContext)
      : json(200, { outcome: 'CURRENCY_UNAVAILABLE' });
  }
  return pathname.endsWith('/api/portal-auth/enrollment/start')
    ? json(200, {
        attempt: {
          journey: 'RETAIL_SELF_ENROLLMENT',
          portalEnrollmentAttemptId: attemptId,
          revision: 1,
          state: 'IN_PROGRESS',
        },
        outcome: 'CREATED',
      })
    : undefined;
};

/** The realm's declared refusal of a start, as its problem body. */
const realmProblem = (tag: string, status: number, code: string) =>
  json(status, {
    _tag: tag,
    code,
    detail: 'refused',
    status,
    title: 'refused',
    type: 'https://ontos.dev/problems/realm',
  });

/** The realm answering every start with one refusal; the other owners as the suite scripts them. */
const refusingStart =
  (answer: Response): Owners =>
  (request) =>
    request.pathname.endsWith('/api/portal-auth/enrollment/start') ? answer : owners(request);

const ownerCalled = (calls: readonly OwnerRequest[], suffix: string) =>
  calls.filter(({ pathname }) => pathname.endsWith(suffix));

const enrollment = {
  body: { displayName: 'Jana Nováková', email: 'jana@example.cz', password: 'correct horse battery staple' },
  channel: 'B2C',
  method: 'POST',
  path: '/customer-enrollments',
} as const;

describe('Storefront access allowlisted by registration (ADR-0039)', () => {
  it.live('admits an origin the registration lists and names it in the CORS headers of the answer', () =>
    Effect.gen(function* listedOrigin() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send({
        channel: 'B2C',
        headers: { origin: STOREFRONT_ORIGIN },
        method: 'GET',
        path: '/markets',
      });
      expect(answer.status).toBe(200);
      expect(answer.headers).toMatchObject({
        'access-control-allow-origin': STOREFRONT_ORIGIN,
        'access-control-expose-headers': 'ETag, Location, Idempotent-Replayed, x-correlation-id',
        vary: 'Origin',
      });
      expect(answer.headers['access-control-allow-credentials']).toBeUndefined();
    }),
  );

  it.live('refuses an origin the registration does not list before any owner, with no CORS headers', () =>
    Effect.gen(function* unlistedOrigin() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send({
        channel: 'B2C',
        headers: { origin: 'https://evil.example' },
        method: 'GET',
        path: '/markets',
      });
      expect([
        answer.status,
        yield* Schema.decodeUnknownEffect(Schema.Struct({ code: Schema.String }))(decodeJson(answer.text)),
      ]).toStrictEqual([403, { code: 'ORIGIN_NOT_ALLOWED' }]);
      expect(answer.headers['access-control-allow-origin']).toBeUndefined();
      expect(wire.calls).toStrictEqual([]);
    }),
  );

  it.live('bounds currency decisions by distinct market and refuses an oversized registration before fan-out', () =>
    Effect.gen(function* marketBudget() {
      for (const size of [1, 10, 11]) {
        const ids = Array.from({ length: size }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`);
        const tuples = ids.map(tuple);
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (request) => {
          if (!request.pathname.endsWith('/reads/market-bootstrap-resolution')) {
            return owners(request);
          }
          return json(200, {
            eligibleMarketResponse: {
              markets: ids.map((id, i) => definition(id, `M${String(i)}`, ['cs-CZ'])),
              outcome: 'ELIGIBLE_MARKET_TUPLES',
              tuples: [...tuples, ...tuples],
            },
            marketResolution:
              size === 1
                ? {
                    outcome: 'MARKET_RESOLVED',
                    selectedTuple: tuple(ids[0] ?? czech),
                    selectionSource: 'SOLE_ELIGIBLE',
                  }
                : { choices: tuples, outcome: 'MARKET_SELECTION_REQUIRED' },
          });
        });
        const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: '/markets' });
        expect(ownerCalled(wire.calls, '/reads/market-bootstrap-resolution')).toHaveLength(1);
        const currency = ownerCalled(wire.calls, '/reads/storefront-purchasing-context');
        if (size > 10) {
          expect(answer.status).toBe(503);
          expect(currency).toHaveLength(0);
        } else {
          expect(answer.status).toBe(200);
          expect(currency.map(({ body }) => body)).toStrictEqual(ids.map((marketId) => ({ channel: 'B2C', marketId })));
          expect(
            (yield* Schema.decodeUnknownEffect(Schema.Struct({ markets: Schema.Array(Schema.Json) }))(
              decodeJson(answer.text),
            )).markets,
          ).toHaveLength(size);
        }
      }
    }),
  );

  it.live('reads no Guest session on the Market list, whose display currencies name no purchase', () =>
    Effect.gen(function* marketsWithoutGuestSession() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send({
        channel: 'B2C',
        headers: { 'ontos-guest-session': 'not-a-session' },
        method: 'GET',
        path: '/markets',
      });
      expect(answer.status).toBe(200);
      expect(ownerCalled(wire.calls, '/reads/storefront-purchasing-context').map(({ body }) => body)).toStrictEqual([
        { channel: 'B2C', marketId: czech },
        { channel: 'B2C', marketId: slovak },
      ]);
    }),
  );

  it.live(
    'lists each Current Market of the seller once, in a stable order, with locales, currency, state, validity',
    () =>
      Effect.gen(function* currentMarkets() {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: '/markets' });
        expect(answer.status).toBe(200);
        const market = (marketId: string, marketCode: string, supported: readonly string[]) => ({
          locales: { primary: supported[0], supported },
          marketCode,
          marketId,
          sellingLegalEntityId: sellerId,
          state: 'ACTIVE',
          validity: { from: '2026-01-01T00:00:00.000Z' },
        });
        expect(decodeJson(answer.text)).toStrictEqual({
          channel: 'B2C',
          markets: [
            { ...market(czech, 'CZ', ['cs-CZ', 'en-GB']), currencyCode: 'CZK' },
            market(slovak, 'SK', ['sk-SK']),
          ],
        });
        expect(ownerCalled(wire.calls, '/reads/storefront-purchasing-context').map(({ body }) => body)).toStrictEqual([
          { channel: 'B2C', marketId: czech },
          { channel: 'B2C', marketId: slovak },
        ]);
        const [asked] = ownerCalled(wire.calls, '/reads/market-bootstrap-resolution');
        expect(asked?.body).toStrictEqual({
          channel: 'B2C',
          sellingLegalEntityRestriction: {
            moduleId: 'core.identity',
            resourceId: sellerId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
          storefrontRef: { appId: client.storefrontAppId, tenantId },
        });
      }),
  );

  it.live('starts an enrollment once with the key and the shopper origin, answering 201 and its Location', () =>
    Effect.gen(function* startEnrollment() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send({
        ...enrollment,
        headers: { 'idempotency-key': 'register-1', origin: STOREFRONT_ORIGIN },
      });
      expect(answer.status).toBe(201);
      expect(answer.location).toBe(`/commerce-storefront-api-api/storefront/v1/customer-enrollments/${attemptId}`);
      expect(decodeJson(answer.text)).toStrictEqual({
        attemptId,
        outcome: 'CREATED',
        revision: 1,
        state: 'IN_PROGRESS',
      });
      const sent = ownerCalled(wire.calls, '/api/portal-auth/enrollment/start');
      expect(sent).toHaveLength(1);
      expect(sent[0]?.headers).toMatchObject({ 'idempotency-key': 'register-1', origin: STOREFRONT_ORIGIN });
      expect(sent[0]?.body).toMatchObject({ journey: 'RETAIL_SELF_ENROLLMENT', sellingLegalEntityId: sellerId });
      // Both enrollment Actions forbid a Legal Entity in the caller's scope: the realm is asked with a Tenant
      // credential, and the token's seller travels in the payload above.
      const realmCredentials = wire.delegations.filter(
        (asked) => Predicate.hasProperty(asked, 'audience') && asked.audience === 'commerce-customer-context',
      );
      expect(realmCredentials).toMatchObject([{ legalEntityScope: 'tenant' }]);
    }),
  );

  it.live('forwards declared B2B company details to the realm', () =>
    Effect.gen(function* companyEnrollment() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send({
        ...enrollment,
        body: {
          ...enrollment.body,
          company: { dic: 'CZ12345678', ico: '12345678', name: 'AKROS Test s.r.o.' },
        },
        headers: { 'idempotency-key': 'register-b2b-1', origin: STOREFRONT_ORIGIN },
      });
      expect(answer.status).toBe(201);
      const sent = ownerCalled(wire.calls, '/api/portal-auth/enrollment/start');
      expect(sent[0]?.body).toMatchObject({
        company: { dic: 'CZ12345678', ico: '12345678', name: 'AKROS Test s.r.o.' },
        journey: 'RETAIL_SELF_ENROLLMENT',
      });
    }),
  );

  it.live('answers an expired portal session of an existing account as CUSTOMER_SESSION_INVALID, not an outage', () =>
    Effect.gen(function* expiredSession() {
      const wire = yield* makeWire(
        makeCommerceStorefrontApiApiRuntime,
        refusingStart(realmProblem('CommercePortalAuthEnrollmentAuthenticationProblem', 401, 'session_required')),
      );
      const answer = yield* wire.send({
        ...enrollment,
        body: { email: 'jana@example.cz', journey: 'EXISTING_ACCOUNT' },
        headers: {
          'idempotency-key': 'register-5',
          'ontos-customer-session': 'commerce-portal.session_token=expired',
          origin: STOREFRONT_ORIGIN,
        },
      });
      expect([
        answer.status,
        yield* Schema.decodeUnknownEffect(Schema.Struct({ code: Schema.String }))(decodeJson(answer.text)),
      ]).toStrictEqual([401, { code: 'CUSTOMER_SESSION_INVALID' }]);
    }),
  );

  it.live(
    'answers a key reused for another enrollment as the realm restates Core: 422 ACTION_IDEMPOTENCY_CONFLICT',
    () =>
      Effect.gen(function* reusedKey() {
        const wire = yield* makeWire(
          makeCommerceStorefrontApiApiRuntime,
          refusingStart(
            realmProblem('CommercePortalAuthEnrollmentIdempotencyConflictProblem', 422, 'idempotency_key_reused'),
          ),
        );
        const answer = yield* wire.send({
          ...enrollment,
          headers: { 'idempotency-key': 'register-1', origin: STOREFRONT_ORIGIN },
        });
        expect([
          answer.status,
          yield* Schema.decodeUnknownEffect(Schema.Struct({ code: Schema.String }))(decodeJson(answer.text)),
        ]).toStrictEqual([422, { code: 'ACTION_IDEMPOTENCY_CONFLICT' }]);
      }),
  );

  it.live('answers a repeat under the same key as the realm replays it: 200 EXISTING, Idempotent-Replayed', () =>
    Effect.gen(function* replayedEnrollment() {
      const replaying: Owners = (request) =>
        request.pathname.endsWith('/api/portal-auth/enrollment/start')
          ? json(200, {
              attempt: {
                journey: 'RETAIL_SELF_ENROLLMENT',
                portalEnrollmentAttemptId: attemptId,
                revision: 2,
                state: 'IN_PROGRESS',
              },
              outcome: 'EXISTING',
              replayed: true,
            })
          : owners(request);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, replaying);
      const answer = yield* wire.send({
        ...enrollment,
        headers: { 'idempotency-key': 'register-1', origin: STOREFRONT_ORIGIN },
      });
      expect([answer.status, answer.headers['idempotent-replayed'], answer.location]).toStrictEqual([
        200,
        'true',
        `/commerce-storefront-api-api/storefront/v1/customer-enrollments/${attemptId}`,
      ]);
      expect(decodeJson(answer.text)).toStrictEqual({
        attemptId,
        outcome: 'EXISTING',
        revision: 2,
        state: 'IN_PROGRESS',
      });
    }),
  );

  it.live('hands the realm the portal cookies of an existing account with the shopper origin, and needs them', () =>
    Effect.gen(function* existingAccount() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const existing = { ...enrollment, body: { email: 'jana@example.cz', journey: 'EXISTING_ACCOUNT' } };
      const withoutSession = yield* wire.send({
        ...existing,
        headers: { 'idempotency-key': 'register-3', 'ontos-customer-session': null, origin: STOREFRONT_ORIGIN },
      });
      expect(withoutSession.status).toBe(401);
      expect(ownerCalled(wire.calls, '/api/portal-auth/enrollment/start')).toStrictEqual([]);

      const answer = yield* wire.send({
        ...existing,
        headers: {
          'idempotency-key': 'register-4',
          'ontos-customer-session': 'commerce-portal.session_token=signed; storefront-cart=c-1',
          origin: STOREFRONT_ORIGIN,
        },
      });
      expect(answer.status).toBe(201);
      const [sent] = ownerCalled(wire.calls, '/api/portal-auth/enrollment/start');
      expect(sent?.headers).toMatchObject({
        cookie: 'commerce-portal.session_token=signed',
        origin: STOREFRONT_ORIGIN,
      });
      expect(sent?.body).toStrictEqual({
        email: 'jana@example.cz',
        journey: 'EXISTING_ACCOUNT',
        sellingLegalEntityId: sellerId,
      });
    }),
  );

  it.live('reads an enrollment back from the realm as the storefront started it, never cached', () =>
    Effect.gen(function* readEnrollment() {
      const reading: Owners = (request) =>
        request.pathname.endsWith(`/api/portal-auth/enrollment/${attemptId}`)
          ? json(200, {
              journey: 'RETAIL_SELF_ENROLLMENT',
              portalEnrollmentAttemptId: attemptId,
              revision: 3,
              state: 'COMPLETE',
            })
          : owners(request);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, reading);
      const answer = yield* wire.send({
        channel: 'B2C',
        headers: { 'ontos-customer-session': 'commerce-portal.session_token=signed; storefront-cart=c-1' },
        method: 'GET',
        path: `/customer-enrollments/${attemptId}`,
      });
      expect([answer.status, answer.headers['cache-control']]).toStrictEqual([200, 'no-store']);
      expect(decodeJson(answer.text)).toStrictEqual({ attemptId, revision: 3, state: 'COMPLETE' });
      const sent = ownerCalled(wire.calls, `/api/portal-auth/enrollment/${attemptId}`);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.headers?.['cookie']).toBe('commerce-portal.session_token=signed');
    }),
  );

  it.live('keeps enrollment ownership private when the shopper has no portal session', () =>
    Effect.gen(function* anonymousEnrollment() {
      const path = `/api/portal-auth/enrollment/${attemptId}`;
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (request) =>
        request.pathname.endsWith(path)
          ? realmProblem('CommercePortalAuthEnrollmentNotFoundProblem', 404, 'attempt_not_found')
          : owners(request),
      );
      const answer = yield* wire.send({
        channel: 'B2C',
        headers: { 'ontos-customer-session': 'storefront-cart=c-1' },
        method: 'GET',
        path: `/customer-enrollments/${attemptId}`,
      });
      expect(answer.status).toBe(404);
      expect(decodeJson(answer.text)).toMatchObject({ code: 'CUSTOMER_ENROLLMENT_NOT_FOUND' });
      const sent = ownerCalled(wire.calls, path);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.headers?.['cookie']).toBeUndefined();
    }),
  );

  it.live('refuses all registered-access routes without a token or with an unlisted origin', () =>
    Effect.gen(function* unauthorizedRegisteredAccess() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const routes = [
        { channel: 'B2C', method: 'GET', path: '/markets' },
        { channel: 'B2C', method: 'GET', path: `/customer-enrollments/${attemptId}` },
        enrollment,
      ] as const;
      for (const route of routes) {
        const headers = { 'idempotency-key': 'refused-registration' };
        const missing = yield* wire.send({ ...route, headers: { ...headers, authorization: null } });
        const refused = yield* wire.send({ ...route, headers: { ...headers, origin: 'https://evil.example' } });
        expect([missing.status, refused.status]).toStrictEqual([401, 403]);
        expect(refused.headers['access-control-allow-origin']).toBeUndefined();
      }
      expect(wire.calls).toStrictEqual([]);
    }),
  );

  it.live('refuses an enrollment without an Idempotency-Key or without an origin before the realm is asked', () =>
    Effect.gen(function* refusedEnrollment() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const withoutKey = yield* wire.send({ ...enrollment, headers: { origin: STOREFRONT_ORIGIN } });
      const withoutOrigin = yield* wire.send({ ...enrollment, headers: { 'idempotency-key': 'register-2' } });
      expect([withoutKey.status, withoutOrigin.status]).toStrictEqual([428, 403]);
      expect(ownerCalled(wire.calls, '/api/portal-auth/enrollment/start')).toStrictEqual([]);
    }),
  );
});

describe('CORS preflight of a published route (ADR-0039)', () => {
  const routes = [
    { method: 'GET', pathname: /^\/commerce-storefront-api-api\/storefront\/v1\/markets$/u },
    { method: 'POST', pathname: /^\/commerce-storefront-api-api\/storefront\/v1\/customer-enrollments$/u },
  ];
  const preflight = (path: string, headers: Readonly<Record<string, string>>) =>
    storefrontPreflightAnswer(
      new Request(`https://edge.example.test/commerce-storefront-api-api/storefront/v1${path}`, {
        headers,
        method: 'OPTIONS',
      }),
      routes,
    );

  it('answers a well-formed origin with the route methods and request headers, for ten minutes', () => {
    const answer = preflight('/customer-enrollments', {
      'access-control-request-method': 'POST',
      origin: 'https://any-shop.example',
    });
    expect(answer?.status).toBe(204);
    expect(answer?.headers).toMatchObject({
      'access-control-allow-headers':
        'authorization, content-type, idempotency-key, if-match, ontos-channel, ontos-customer-session, ontos-guest-session, traceparent, x-correlation-id',
      'access-control-allow-methods': 'POST',
      'access-control-allow-origin': 'https://any-shop.example',
      'access-control-max-age': '600',
      vary: 'Origin',
    });
  });

  it('refuses a malformed origin or an unpublished method without CORS headers, and leaves other paths alone', () => {
    for (const headers of [
      { 'access-control-request-method': 'GET', origin: 'https://shop.example.cz/path' },
      { 'access-control-request-method': 'DELETE', origin: STOREFRONT_ORIGIN },
    ]) {
      const answer = preflight('/markets', headers);
      expect(answer?.status).toBe(403);
      expect(answer?.headers['access-control-allow-origin']).toBeUndefined();
    }
    expect(
      preflight('/unknown', { 'access-control-request-method': 'GET', origin: STOREFRONT_ORIGIN }),
    ).toBeUndefined();
  });
});
