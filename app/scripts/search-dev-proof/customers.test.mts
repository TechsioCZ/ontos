import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, Layer, Option, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  BUSINESS_CUSTOMERS_NEED,
  RETAIL_CUSTOMER_NEED,
  loadCustomers,
  portalEndpoint,
  setupPortal,
} from './customers.mts';
import type { JsonBody } from './http.mts';
import {
  readPortalEnrollment,
  signInPerson,
  signOutPerson,
  signedOut,
  startPortalEnrollment,
  verifyEmail,
} from './portal.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';

/*
 * The customers file of the signed-in storefront checks: read only when private to its owner, decoded through its
 * schema, and every part DEV lacks reported MISSING with what to provision, never a secret.
 */

const directory = mkdtempSync(path.join(tmpdir(), 'search-dev-proof-customers-'));
const password = 'portal-secret-password';
const host = 'shell.invalid';
const shell = `https://${host}`;
const shop = 'https://shop.invalid';
const retailOnly = {
  portal: {
    authBaseUrl: 'https://shell.invalid/commerce-customer-context-api/api/portal-auth',
    trustedOrigin: shop,
  },
  retail: {
    pricedQuery: 'orchidej',
    retailProfileId: 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b',
    shopper: { email: 'shopper@example.invalid', password },
  },
  schemaVersion: 1,
};
const STEP = 'storefront customers';
const write = (name: string, content: JsonBody, mode: number) => {
  const file = path.join(directory, name);
  writeFileSync(file, JSON.stringify(content));
  chmodSync(file, mode);
  return file;
};

const config = write('dev.json', { origins: { shell, storefront: shop } }, 0o600);
const load = (file: string) =>
  Effect.gen(function* loaded() {
    const customers = yield* loadCustomers(file, shell, config);
    const recorder = yield* ProofRecorder;
    return { checks: yield* recorder.checks, customers, needs: yield* recorder.needsOnDev };
  }).pipe(Effect.provide(Layer.merge(ProofRecorderLive, NodeServices.layer)));

it.effect('reports an absent file MISSING with both needs', () =>
  Effect.gen(function* absent() {
    const { checks, customers, needs } = yield* load(path.join(directory, 'absent.json'));
    expect(Option.isNone(customers)).toBe(true);
    expect(checks).toMatchObject([{ phase: 'config', step: STEP, verdict: 'MISSING' }]);
    expect(needs).toEqual([RETAIL_CUSTOMER_NEED, BUSINESS_CUSTOMERS_NEED]);
  }),
);

it.effect('refuses a file others can read, without reading it', () =>
  Effect.gen(function* unsafe() {
    const { checks, customers } = yield* load(write('open.json', retailOnly, 0o644));
    expect(Option.isNone(customers)).toBe(true);
    expect(checks).toMatchObject([{ step: STEP, verdict: 'FAIL' }]);
  }),
);

it.effect('fails a file of another shape without quoting it', () =>
  Effect.gen(function* invalid() {
    const { checks } = yield* load(write('invalid.json', { ...retailOnly, schemaVersion: 2 }, 0o600));
    expect(checks).toMatchObject([{ step: STEP, verdict: 'FAIL' }]);
    expect(JSON.stringify(checks)).not.toContain(password);
  }),
);

it.effect('reads a Retail-only file and reports the business buyers MISSING, printing no password', () =>
  Effect.gen(function* retail() {
    const { checks, customers, needs } = yield* load(write('retail.json', retailOnly, 0o600));
    expect(customers.pipe(Option.map(({ retail: shopper }) => shopper?.pricedQuery))).toEqual(Option.some('orchidej'));
    expect(checks.map(({ step, verdict }) => [verdict, step])).toEqual([
      ['PASS', STEP],
      ['MISSING', 'business buyers'],
    ]);
    expect(needs).toEqual([BUSINESS_CUSTOMERS_NEED]);
    expect(JSON.stringify(checks)).not.toContain(password);
  }),
);

it.effect('refuses a portal URL with a query', () =>
  Effect.gen(function* withQuery() {
    const portal = {
      authBaseUrl: 'https://shell.invalid/commerce-customer-context-api/api/portal-auth?next=1',
      trustedOrigin: shop,
    };
    const { checks } = yield* load(write('http.json', { ...retailOnly, portal }, 0o600));
    expect(checks).toMatchObject([{ step: STEP, verdict: 'FAIL' }]);
  }),
);

it.effect('reads dedicated credentials privately without accepting an asserted principal or Shell origin', () =>
  Effect.gen(function* dedicated() {
    const provision = {
      administrator: { email: 'private@example.invalid', password, principalId: 'untrusted' },
      resolveKey: 'private-resolver',
      runId: 'b0000000-0000-4000-8000-000000000001',
      shellOrigin: 'https://untrusted.invalid',
      validFrom: '2026-01-01T00:00:00.000Z',
    };
    const { checks, customers } = yield* load(write('dedicated.json', { ...retailOnly, b2b: { provision } }, 0o600));
    const privateInputs = Option.getOrUndefined(customers)?.b2b?.provision;
    expect(privateInputs?.runId).toBe(provision.runId);
    expect(privateInputs?.administrator).not.toHaveProperty('principalId');
    expect(privateInputs).not.toHaveProperty('shellOrigin');
    expect(JSON.stringify(checks)).not.toContain('private');
    expect(JSON.stringify(privateInputs)).not.toContain(provision.resolveKey);
  }),
);

it.effect('only sends credentials to the configured DEV public portal and never follows redirects', () =>
  Effect.gen(function* pinned() {
    const calls: Request[] = [];
    const send: typeof fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return Response.redirect('https://other.invalid/', 307);
    };
    const { authBaseUrl, trustedOrigin } = retailOnly.portal;
    const attempt = (portal: typeof retailOnly.portal) =>
      Effect.gen(function* login() {
        const standalone = yield* setupPortal(shell, config, portal).pipe(
          Effect.provide(Layer.merge(ProofRecorderLive, NodeServices.layer)),
        );
        const { customers } = yield* load(write('destination.json', { ...retailOnly, portal }, 0o600));
        expect(Option.isSome(standalone)).toBe(Option.isSome(customers));
        if (Option.isSome(customers) && customers.value.retail !== undefined) {
          const endpoint = {
            ...portalEndpoint(customers.value),
            bearer: Redacted.make('edge'),
            channel: 'B2C' as const,
            tenantId: 'demo',
          };
          const { shopper } = customers.value.retail;
          yield* signInPerson(endpoint, shopper);
          yield* signOutPerson(endpoint, shopper.password);
          yield* verifyEmail(endpoint, shopper.password);
        }
        return customers;
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, send));
    for (const url of [
      authBaseUrl.replace(host, 'other.invalid'),
      authBaseUrl.replace(host, 'user@shell.invalid'),
      authBaseUrl.replace(host, 'shell.invalid:443'),
      authBaseUrl.replace(host, 'shell.invalid:8443'),
      authBaseUrl.replace('/commerce-customer-context-api', ''),
      authBaseUrl.replace('/api/', '/wrong/%2e%2e/api/'),
      `${authBaseUrl}/`,
      `${authBaseUrl}?`,
      `${authBaseUrl}#`,
      `${authBaseUrl}/other`,
    ]) {
      expect(Option.isNone(yield* attempt({ authBaseUrl: url, trustedOrigin }))).toBe(true);
    }
    for (const value of [
      'https://other.invalid',
      `${trustedOrigin}/scope`,
      `${trustedOrigin}:443`,
      `${trustedOrigin}#`,
    ]) {
      expect(Option.isNone(yield* attempt({ authBaseUrl, trustedOrigin: value }))).toBe(true);
    }
    expect(calls).toHaveLength(0);
    expect(Option.isSome(yield* attempt(retailOnly.portal))).toBe(true);
    expect(calls.map((request) => new URL(request.url).pathname)).toEqual(
      ['/portal-sessions', '/portal-sessions/current', '/email-verifications'].map(
        (suffix) => `/commerce-storefront-api-api/storefront/v1${suffix}`,
      ),
    );
    for (const request of calls) {
      expect(new URL(request.url).origin).toBe(shell);
      expect(request.headers.get('origin')).toBe(trustedOrigin);
      expect(request.redirect).toBe('error');
    }
  }),
);

const subject = 'realm-subject';
const keyHeader = 'idempotency-key';
const accountPath = '/commerce-storefront-api-api/storefront/v1/portal-account';
const cookie = '__Secure-commerce-portal.session_token=opaque%2Fvalue';
const access = { ...retailOnly.portal, bearer: Redacted.make('edge'), channel: 'B2B' as const, tenantId: 'demo' };
const person = { email: retailOnly.retail.shopper.email, password: Redacted.make(password) };
const headers = { 'cache-control': 'no-store' };
const loginResponse = (cookies: readonly string[]) =>
  Response.json(
    { outcome: 'SESSION_CREATED' },
    {
      headers: { ...headers, location: accountPath, 'ontos-portal-set-cookies': JSON.stringify(cookies) },
      status: 201,
    },
  );
const accountResponse = (tenantId: string) =>
  Response.json(
    {
      account: { email: person.email, id: subject, name: 'buyer', partyId: 'party', tenantId },
      state: 'authenticated',
    },
    { headers },
  );
it.effect('relays only the exact realm session and uses the authenticated account subject of this tenant', () =>
  Effect.gen(function* authenticated() {
    const calls: Request[] = [];
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      calls.push(request);
      if (request.method === 'POST') {
        return loginResponse([`${cookie}; HttpOnly; Secure; Path=/`, 'commerce-portal.other=ignored']);
      }
      if (request.method === 'GET') {
        return accountResponse('demo');
      }
      return new Response(null, { headers, status: 204 });
    };
    const login = yield* Effect.gen(function* journey() {
      const result = yield* signInPerson(access, person);
      const session = Option.getOrThrow(result.session);
      expect(Redacted.value(session)).toBe(cookie);
      expect(Redacted.value(Option.getOrThrow(result.subject))).toBe(subject);
      expect(signedOut(yield* signOutPerson(access, session))).toBe(true);
      return result;
    }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, send));
    expect(JSON.stringify(login)).not.toContain('opaque');
    expect(JSON.stringify(login)).not.toContain(subject);
    expect(calls.map((request) => request.method)).toEqual(['POST', 'GET', 'DELETE']);
    expect(calls.map((request) => request.headers.get('ontos-customer-session'))).toEqual([null, cookie, cookie]);
    expect(calls.map((request) => request.headers.get(keyHeader))).toEqual([
      expect.any(String),
      null,
      expect.any(String),
    ]);
    expect(new Set(calls.map((request) => request.headers.get(keyHeader))).size).toBe(3);
    for (const request of calls) {
      expect(request.headers.get('authorization')).toBe('Bearer edge');
      expect(request.headers.get('ontos-channel')).toBe('B2B');
      expect(request.headers.get('origin')).toBe(shop);
      expect(request.headers.get('cookie')).toBeNull();
      expect(request.redirect).toBe('error');
      expect(request.credentials).toBe('omit');
    }
  }),
);
it.effect('rejects duplicate cookies and withholds a foreign tenant subject while preserving cleanup', () =>
  Effect.gen(function* refuse() {
    const responses = [loginResponse([cookie, cookie]), loginResponse([cookie]), accountResponse('other')];
    const send: typeof fetch = async () => responses.shift() ?? Response.error();
    const login = signInPerson(access, person).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    expect(Option.isNone((yield* login).session)).toBe(true);
    const foreign = yield* login;
    expect(Option.isSome(foreign.session)).toBe(true);
    expect(Option.isNone(foreign.subject)).toBe(true);
    expect(responses).toHaveLength(0);
  }),
);
it.effect('only the B2C client starts enrollment with the supplied stable key', () =>
  Effect.gen(function* enrollment() {
    const calls: Request[] = [];
    const send: typeof fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return Response.json({}, { headers });
    };
    for (const channel of ['B2B', 'B2C'] as const) {
      yield* startPortalEnrollment({ ...access, channel }, { ...person, displayName: 'Shopper' }, 'stable-key').pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, send),
      );
    }
    const attemptId = 'eef78996-25d5-4e31-91f9-361a7c177f13';
    yield* readPortalEnrollment({ ...access, channel: 'B2C' }, attemptId).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe(`${calls[0]?.url}/${attemptId}`);
    expect(calls[1]?.headers.get(keyHeader)).toBeNull();
    expect(calls[0]?.headers.get(keyHeader)).toBe('stable-key');
    expect(calls[0]?.headers.get('ontos-channel')).toBe('B2C');
    expect(calls[0]?.url).toBe(`${shell}/commerce-storefront-api-api/storefront/v1/customer-enrollments`);
  }),
);
