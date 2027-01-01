import { CATALOG_PAGE_PRICES_USE_HEADER } from '@app/pricing-contracts/catalog-page-prices';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { STOREFRONT_ORIGIN, client, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { OwnerRequest, Owners, Sent } from './storefront-wire-edge.ts';

/*
 * Demo divergence (demo/sales-crm only): the demo storefronts' Commerce Portal realm routes. Each route calls exactly its
 * one realm operation through the Shell, with the shopper's portal-realm cookies and admitted origin, decodes the realm's
 * answer with its own public schema and hands the realm's cookies back in `Ontos-Portal-Set-Cookies`.
 */

const REALM = '/commerce-customer-context-api/api/portal-auth';
const sessionCookie = 'commerce-portal.session_token=fresh; Path=/; HttpOnly; SameSite=Lax';
const variantId = '11111111-1111-4111-8111-111111111111';
const productId = '22222222-2222-4222-8222-222222222222';
const unitId = '33333333-3333-4333-8333-333333333333';
const profile = {
  contactEmail: 'jana@example.cz',
  displayName: 'Jana Nováková',
  phone: '+420 600 000 000',
  version: 'a'.repeat(64),
};
const consent = {
  decision: 'GRANTED',
  notice: { language: 'cs', noticeVersionId: 'demo-newsletter.cs.v1', wording: 'Souhlasím.' },
  revision: 2,
};
const enrollment = {
  journey: 'RETAIL_SELF_ENROLLMENT',
  portalEnrollmentAttemptId: '99999999-9999-4999-8999-999999999999',
  revision: 3,
  state: 'VERIFICATION_REQUIRED',
};
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId: client.tenantId,
});
const selection = {
  catalogSelection: {
    productRef: catalogRef('commerce.catalog.product', productId),
    variantRef: catalogRef('commerce.catalog.variant', variantId),
  },
  unitBasis: { quantity: '1', unitRef: catalogRef('commerce.catalog.product-unit', unitId) },
};

const savedAddressRef = (resourceId: string) => ({
  moduleId: 'commerce.customer-context',
  resourceId,
  resourceType: 'commerce.customer-context.saved-address',
  tenantId: client.tenantId,
});
const postalAddress = { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };
const addressBook = {
  addresses: [
    {
      label: 'Domů',
      lifecycle: 'ACTIVE',
      origin: { kind: 'COMMERCE_ONLY', postalAddress },
      profile: { kind: 'RETAIL', profileRef: { resourceId: 'profile-1' } },
      purposes: ['DELIVERY'],
      revision: 2,
      savedAddressRef: savedAddressRef('address-1'),
    },
    {
      lifecycle: 'ACTIVE',
      origin: { contactPointRef: { resourceId: 'cp-1' }, kind: 'PARTY_BACKED', partyRef: { resourceId: 'party-1' } },
      profile: { kind: 'RETAIL', profileRef: { resourceId: 'profile-1' } },
      purposes: ['BILLING'],
      revision: 1,
      savedAddressRef: savedAddressRef('address-2'),
    },
  ],
  defaults: { delivery: savedAddressRef('address-1'), profile: { kind: 'RETAIL' }, revision: 4 },
};

/** Response headers that set these cookies. */
const withCookies = (cookies: readonly string[]) => {
  const headers = new Headers();
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie);
  }
  return headers;
};

/** The realm's answer of each operation it is asked, by method and path. */
const realmAnswers = {
  'GET /customer-account': () =>
    json(200, {
      account: {
        email: 'jana@example.cz',
        id: 'subject-1',
        name: 'Jana',
        partyId: 'party-1',
        tenantId: client.tenantId,
      },
      state: 'authenticated',
    }),
  'GET /customer-address-book': () => json(200, addressBook),
  'GET /customer-consent': () => json(200, consent),
  'GET /customer-profile': () => json(200, profile),
  'GET /enrollment/current': () => json(200, enrollment),
  'GET /verify-email': () => json(200, { outcome: 'EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT' }),
  'POST /catalog-page-prices': () =>
    json(200, {
      _tag: 'CATALOG_PAGE_PRICED',
      dealerDiscountBps: 1250,
      effectiveAt: '2026-12-13T08:00:00.000Z',
      prices: [{ ...selection, _tag: 'NO_APPLICABLE_PRICE', retryable: false }],
    }),
  'POST /change-password': () => json(200, { outcome: 'PASSWORD_CHANGED' }),
  'POST /customer-address-book': () => json(200, { outcome: 'SAVED' }),
  'POST /customer-consent': () => json(200, { ...consent, revision: 3 }),
  'POST /customer-profile': () => json(200, profile),
  'POST /enrollment/current/restart': () => json(200, { ...enrollment, revision: 1, state: 'IN_PROGRESS' }),
  'POST /enrollment/current/resume': () => json(200, { ...enrollment, state: 'IN_PROGRESS' }),
  'POST /request-password-reset': () => json(200, { outcome: 'ACCOUNT_RECOVERY_STARTED' }),
  'POST /reset-password': () => json(200, { outcome: 'ACCOUNT_RECOVERY_COMPLETED_SAME_SUBJECT' }),
  'POST /send-verification-email': () => json(200, { outcome: 'EMAIL_VERIFICATION_REQUESTED' }),
  'POST /sign-in/email': () =>
    Response.json(
      { outcome: 'SESSION_CREATED', session: { sessionRef: 'kept-by-the-realm' } },
      { headers: withCookies([sessionCookie, 'staff.session_token=never; Path=/']) },
    ),
  'POST /sign-out': () =>
    Response.json(
      { outcome: 'SESSION_REVOKED' },
      { headers: withCookies(['commerce-portal.session_token=; Max-Age=0; Path=/']) },
    ),
} satisfies Readonly<Record<string, () => Response>>;

const operationOf = ({ method, pathname }: OwnerRequest) => `${method} ${pathname.slice(REALM.length)}`;

const answers = new Map(Object.entries(realmAnswers));

/** The realm: each operation answered as scripted in `refusals` at the time of the call, else as it usually is. */
const realm =
  (refusals: ReadonlyMap<string, () => Response> = new Map()): Owners =>
  (request) => {
    const operation = operationOf(request);
    const answer = refusals.get(operation) ?? answers.get(operation);
    return request.pathname.startsWith(REALM) ? answer?.() : undefined;
  };

const problem = (status: number, code: string) =>
  json(status, {
    _tag: 'RealmProblem',
    code,
    detail: 'refused',
    status,
    title: 'refused',
    type: 'https://ontos.dev/problems/realm',
  });

const change = (sent: Omit<Sent, 'channel'>): Sent => ({
  ...sent,
  channel: 'B2C',
  headers: { 'idempotency-key': `key-${sent.path}`, origin: STOREFRONT_ORIGIN, ...sent.headers },
});
const read = (path: string): Sent => ({ channel: 'B2C', method: 'GET', path });

const decodeCode = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }));
const realmCalls = (calls: readonly OwnerRequest[]) =>
  calls.filter(({ pathname }) => pathname.startsWith(REALM)).map(operationOf);

describe('demo portal routes: one fixed realm operation each', () => {
  it.live('RD-91: reads the account the realm admits, and an unproven session as anonymous', () =>
    Effect.gen(function* session() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const answer = yield* wire.send(read('/portal-account'));
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toMatchObject({ account: { partyId: 'party-1' }, state: 'authenticated' });
      const [asked] = wire.calls;
      expect(asked?.headers?.['cookie']).toBe('commerce-portal.session_token=portal-session-secret');
      expect(asked?.headers?.['authorization']).toBe('Bearer delegated');

      // The company the realm decided reaches the shop unchanged, also one it cannot use.
      for (const company of [
        {
          companyId: '25579126',
          counterpartyId: 'counterparty-1',
          name: 'První čestná s.r.o.',
          partyId: 'company-party',
          permissions: ['counterparty.profile.read'],
          profileId: 'profile-1',
          state: 'ACTIVE',
        },
        { state: 'UNAVAILABLE' },
      ]) {
        const buyer = yield* makeWire(
          makeCommerceStorefrontApiApiRuntime,
          realm(
            new Map([
              [
                'GET /customer-account',
                () =>
                  json(200, {
                    account: {
                      company,
                      email: 'jana@example.cz',
                      id: 'subject-1',
                      name: 'Jana',
                      partyId: 'party-1',
                      tenantId: client.tenantId,
                    },
                    state: 'authenticated',
                  }),
              ],
            ]),
          ),
        );
        const shown = yield* buyer.send(read('/portal-account'));
        expect(decodeJson(shown.text)).toMatchObject({ account: { company } });
      }

      const anonymous = yield* makeWire(
        makeCommerceStorefrontApiApiRuntime,
        realm(new Map([['GET /customer-account', () => problem(401, 'authentication_failed')]])),
      );
      const unproven = yield* anonymous.send(read('/portal-account'));
      expect([unproven.status, decodeJson(unproven.text)]).toStrictEqual([200, { state: 'anonymous' }]);
    }),
  );

  it.live('RD-92: a failed enrollment is readable so the customer can explicitly restart it', () =>
    Effect.gen(function* failedEnrollment() {
      const owner = realm(new Map([['GET /enrollment/current', () => json(200, { ...enrollment, state: 'FAILED' })]]));
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owner);
      const answer = yield* wire.send(read('/portal-account/enrollment'));
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual({ revision: 3, state: 'FAILED' });
    }),
  );

  it.live('RD-92 RD-93 RD-94: answers only the public fields of each read', () =>
    Effect.gen(function* reads() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const enrolled = yield* wire.send(read('/portal-account/enrollment'));
      expect(decodeJson(enrolled.text)).toStrictEqual({ revision: 3, state: 'VERIFICATION_REQUIRED' });
      const own = yield* wire.send(read('/portal-account/profile'));
      expect(decodeJson(own.text)).toStrictEqual(profile);
      const given = yield* wire.send(read('/portal-account/consent'));
      expect(decodeJson(given.text)).toStrictEqual(consent);
      expect(realmCalls(wire.calls)).toStrictEqual([
        'GET /enrollment/current',
        'GET /customer-profile',
        'GET /customer-consent',
      ]);
    }),
  );

  it.live('RD-96: prices the page in the token Tenant and Channel and answers each variant', () =>
    Effect.gen(function* prices() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const answer = yield* wire.send({
        body: {
          currencyCode: 'CZK',
          marketId: 'market-cz',
          unit: { quantity: '1', unitId },
          variants: [{ productId, variantId }],
        },
        channel: 'B2C',
        // The shopper's side cannot choose what the route asks for.
        headers: { [CATALOG_PAGE_PRICES_USE_HEADER]: 'everything' },
        method: 'POST',
        path: '/portal-account/catalog-page-prices',
      });
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual({
        dealerDiscountBps: 1250,
        outcome: 'PRICED',
        prices: [{ outcome: 'NO_APPLICABLE_PRICE', variantId }],
      });
      const [asked] = wire.calls;
      expect(asked?.body).toStrictEqual({
        channelId: 'B2C',
        currencyCode: 'CZK',
        items: [selection],
        marketId: 'market-cz',
      });
      // The route drops the Quantity Tiers, and says so beside the unchanged question.
      expect(asked?.headers?.[CATALOG_PAGE_PRICES_USE_HEADER]).toBe('amounts');
    }),
  );

  it.live('ACT-88: signs in once with the origin, answering 201, Location and only the realm cookies', () =>
    Effect.gen(function* signIn() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const answer = yield* wire.send(
        change({
          body: { email: 'jana@example.cz', password: 'correct horse battery staple', rememberMe: true },
          method: 'POST',
          path: '/portal-sessions',
        }),
      );
      expect(answer.status).toBe(201);
      expect(answer.location).toBe('/commerce-storefront-api-api/storefront/v1/portal-account');
      expect(decodeJson(answer.text)).toStrictEqual({ outcome: 'SESSION_CREATED' });
      expect(decodeJson(answer.headers['ontos-portal-set-cookies'] ?? '')).toStrictEqual([sessionCookie]);
      expect(answer.headers['set-cookie']).toBeUndefined();
      const [asked] = wire.calls;
      expect(asked?.headers?.['origin']).toBe(STOREFRONT_ORIGIN);
      expect(asked?.body).toStrictEqual({
        email: 'jana@example.cz',
        password: 'correct horse battery staple',
        rememberMe: true,
      });
    }),
  );

  it.live('ACT-89: signs out and answers 204 with the cookies that clear the session', () =>
    Effect.gen(function* signOut() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const answer = yield* wire.send(change({ method: 'DELETE', path: '/portal-sessions/current' }));
      expect([answer.status, answer.text]).toStrictEqual([204, '']);
      expect(decodeJson(answer.headers['ontos-portal-set-cookies'] ?? '')).toStrictEqual([
        'commerce-portal.session_token=; Max-Age=0; Path=/',
      ]);
      expect(realmCalls(wire.calls)).toStrictEqual(['POST /sign-out']);
    }),
  );

  it.live('ACT-92 ACT-93: answers the enrollment at its Location', () =>
    Effect.gen(function* enrollmentChanges() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      for (const [path, state] of [
        ['/portal-account/enrollment/resumptions', 'IN_PROGRESS'],
        ['/portal-account/enrollment/restarts', 'IN_PROGRESS'],
      ] as const) {
        const answer = yield* wire.send(change({ body: {}, method: 'POST', path }));
        expect(answer.status, path).toBe(201);
        expect(answer.location).toBe('/commerce-storefront-api-api/storefront/v1/portal-account/enrollment');
        expect(decodeJson(answer.text)).toMatchObject({ state });
      }
      expect(realmCalls(wire.calls)).toStrictEqual([
        'POST /enrollment/current/resume',
        'POST /enrollment/current/restart',
      ]);
    }),
  );

  it.live('ACT-94 ACT-95 ACT-96: replaces each with the stated body', () =>
    Effect.gen(function* accountChanges() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const changedProfile = yield* wire.send(
        change({ body: profile, method: 'PUT', path: '/portal-account/profile' }),
      );
      expect([changedProfile.status, decodeJson(changedProfile.text)]).toStrictEqual([200, profile]);
      const consentChange = {
        decision: 'WITHDRAWN',
        expectedRevision: 2,
        noticeAcknowledged: false,
        noticeVersionId: 'demo-newsletter.cs.v1',
        requestId: '44444444-4444-4444-8444-444444444444',
      };
      const changedConsent = yield* wire.send(
        change({ body: consentChange, method: 'PUT', path: '/portal-account/consent' }),
      );
      expect(changedConsent.status).toBe(200);
      const password = yield* wire.send(
        change({
          body: { currentPassword: 'old password value', newPassword: 'new password value' },
          method: 'PUT',
          path: '/portal-account/password',
        }),
      );
      expect([password.status, decodeJson(password.text)]).toStrictEqual([200, { outcome: 'PASSWORD_CHANGED' }]);
      expect(wire.calls.map(({ body }) => body)).toStrictEqual([
        profile,
        consentChange,
        { currentPassword: 'old password value', newPassword: 'new password value' },
      ]);
    }),
  );

  it.live('ACT-90 ACT-97 ACT-98 ACT-99: carries each e-mail link', () =>
    Effect.gen(function* recovery() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const requested = yield* wire.send(
        change({ body: { email: 'jana@example.cz' }, method: 'POST', path: '/password-reset-requests' }),
      );
      expect([requested.status, decodeJson(requested.text)]).toStrictEqual([
        200,
        { outcome: 'ACCOUNT_RECOVERY_STARTED' },
      ]);
      const reset = yield* wire.send(
        change({
          body: { newPassword: 'new password value', token: 'reset-token' },
          method: 'POST',
          path: '/password-resets',
        }),
      );
      expect(decodeJson(reset.text)).toStrictEqual({ outcome: 'ACCOUNT_RECOVERY_COMPLETED_SAME_SUBJECT' });
      const resent = yield* wire.send(
        change({ body: { email: 'jana@example.cz' }, method: 'POST', path: '/email-verification-requests' }),
      );
      expect(decodeJson(resent.text)).toStrictEqual({ outcome: 'EMAIL_VERIFICATION_REQUESTED' });
      const verified = yield* wire.send(
        change({ body: { token: 'verify-token' }, method: 'POST', path: '/email-verifications' }),
      );
      expect(decodeJson(verified.text)).toStrictEqual({ outcome: 'EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT' });
      expect(realmCalls(wire.calls)).toStrictEqual([
        'POST /request-password-reset',
        'POST /reset-password',
        'POST /send-verification-email',
        'GET /verify-email',
      ]);
    }),
  );
});

describe('demo portal routes: the address book', () => {
  it.live('RD-95: answers each saved address by its identifier and postal text, never the realm refs', () =>
    Effect.gen(function* addresses() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const answer = yield* wire.send(read('/portal-account/addresses'));
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual({
        addresses: [
          {
            addressId: 'address-1',
            label: 'Domů',
            postalAddress,
            purposes: ['DELIVERY'],
            revision: 2,
            source: 'STOREFRONT',
          },
          { addressId: 'address-2', purposes: ['BILLING'], revision: 1, source: 'PARTY' },
        ],
        defaults: { delivery: 'address-1', revision: 4 },
      });
    }),
  );

  it.live('ACT-91: sends one address book command as the customer stated it', () =>
    Effect.gen(function* addressChange() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const command = {
        addressId: 'address-1',
        operation: 'remove',
        operationId: '55555555-5555-4555-8555-555555555555',
        revision: 2,
      };
      const answer = yield* wire.send(
        change({ body: command, method: 'POST', path: '/portal-account/address-book/commands' }),
      );
      expect([answer.status, decodeJson(answer.text)]).toStrictEqual([200, { outcome: 'SAVED' }]);
      expect(wire.calls.map(({ body }) => body)).toStrictEqual([command]);
    }),
  );
});

describe('demo portal routes: refusals', () => {
  it.live('ID-03 RD-08: refuses a change without the shopper origin before the realm is asked', () =>
    Effect.gen(function* noOrigin() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const answer = yield* wire.send(
        change({ body: profile, headers: { origin: null }, method: 'PUT', path: '/portal-account/profile' }),
      );
      expect([answer.status, decodeCode(decodeJson(answer.text)).code]).toStrictEqual([403, 'ORIGIN_NOT_ALLOWED']);
      expect(realmCalls(wire.calls)).toStrictEqual([]);
    }),
  );

  it.live('ID-03 RD-08: refuses a change without an Idempotency-Key before the realm is asked', () =>
    Effect.gen(function* noKey() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const answer = yield* wire.send(
        change({
          body: { email: 'jana@example.cz' },
          headers: { 'idempotency-key': null },
          method: 'POST',
          path: '/password-reset-requests',
        }),
      );
      expect([answer.status, decodeCode(decodeJson(answer.text)).code]).toStrictEqual([
        428,
        'ACTION_IDEMPOTENCY_KEY_REQUIRED',
      ]);
      expect(realmCalls(wire.calls)).toStrictEqual([]);
    }),
  );

  it.live('ID-03 RD-08: refuses an undeclared body member and an unpublished realm path before the realm', () =>
    Effect.gen(function* undeclared() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm());
      const extra = yield* wire.send(
        change({
          body: { email: 'jana@example.cz', owner: 'merchandise' },
          method: 'POST',
          path: '/password-reset-requests',
        }),
      );
      expect(extra.status).toBe(400);
      const unlisted = yield* wire.send(change({ body: {}, method: 'POST', path: '/portal-account/two-factor' }));
      expect(unlisted.status).toBe(404);
      expect(realmCalls(wire.calls)).toStrictEqual([]);
    }),
  );

  it.live('ID-03 RD-08: answers the realm refusals as their public problems', () =>
    Effect.gen(function* refusals() {
      const cases = [
        [
          change({ body: { email: 'a@b.cz', password: 'wrong password!' }, method: 'POST', path: '/portal-sessions' }),
          'POST /sign-in/email',
          problem(401, 'authentication_failed'),
          401,
          'PORTAL_CREDENTIALS_INVALID',
        ],
        [
          change({ body: { email: 'a@b.cz', password: 'right password!' }, method: 'POST', path: '/portal-sessions' }),
          'POST /sign-in/email',
          problem(403, 'verification_required'),
          403,
          'PORTAL_EMAIL_UNVERIFIED',
        ],
        [
          read('/portal-account/profile'),
          'GET /customer-profile',
          problem(401, 'authentication_failed'),
          401,
          'CUSTOMER_SESSION_INVALID',
        ],
        [read('/portal-account'), 'GET /customer-account', problem(403, 'forbidden'), 403, 'PROFILE_ACCESS_DENIED'],
        [
          read('/portal-account/enrollment'),
          'GET /enrollment/current',
          problem(404, 'attempt_not_found'),
          404,
          'CUSTOMER_ENROLLMENT_NOT_FOUND',
        ],
        [
          change({ body: profile, method: 'PUT', path: '/portal-account/profile' }),
          'POST /customer-profile',
          problem(409, 'profile_conflict'),
          409,
          'ACTION_REVISION_CONFLICT',
        ],
        [
          change({
            body: { currentPassword: 'x', newPassword: 'new password value' },
            method: 'PUT',
            path: '/portal-account/password',
          }),
          'POST /change-password',
          problem(400, 'current_password_invalid'),
          400,
          'PORTAL_CURRENT_PASSWORD_INVALID',
        ],
        [
          change({
            body: { newPassword: 'new password value', token: 'used' },
            method: 'POST',
            path: '/password-resets',
          }),
          'POST /reset-password',
          problem(400, 'INVALID_TOKEN'),
          400,
          'PORTAL_LINK_INVALID',
        ],
        [
          change({ body: { email: 'a@b.cz' }, method: 'POST', path: '/password-reset-requests' }),
          'POST /request-password-reset',
          problem(429, 'rate_limited'),
          429,
          'ACTION_RATE_LIMITED',
        ],
      ] as const;
      const scripted = new Map<string, () => Response>();
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, realm(scripted));
      for (const [sent, operation, refusal, status, code] of cases) {
        scripted.set(operation, () => refusal);
        const answer = yield* wire.send(sent);
        expect([answer.status, decodeCode(decodeJson(answer.text)).code], operation).toStrictEqual([status, code]);
      }
    }),
  );
});
