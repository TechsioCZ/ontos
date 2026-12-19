import { Effect, Option, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { GATEWAY_ASSERTION_TTL_SECONDS } from '../../packages/shared-contracts/src/gateway-context.ts';
import { StorefrontClientFileSchema } from './config.mts';
import type { DevProofConfig, ProofAccount, ProofAccountKey } from './config.mts';
import { RETAIL_CUSTOMER_NEED, StorefrontCustomersFileSchema } from './customers.mts';
import type { JsonValue } from './http.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';
import { judgePricedListing, judgeRevokedSession, runRetailProof } from './retail.mts';

/*
 * Fixtures of the signed-in Retail check: an inert DEV configuration on `.invalid` origins, a provisioned shopper,
 * and a scripted HTTP client that answers each request with the next reply and records what was sent.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const account = (key: ProofAccountKey): ProofAccount => ({
  email: `${key}@example.invalid`,
  expectedState: 'authenticated',
  key,
  password: Redacted.make('unused'),
  principalId: key,
  tenantId,
});
const client = Schema.decodeUnknownSync(StorefrontClientFileSchema)({
  clientId: '4ace6e93-22c5-48ef-bae2-d57096f883df',
  marketId: '6062b373-37a2-4c50-a1fa-db60087590e6',
  secret: 'unused',
  sellingLegalEntityId: '8ecba3b9-7ea2-4840-a58c-05a36dfac693',
  storefrontAppId: 'shop',
  storefrontApplicationId: '14d14c1b-cd49-43c0-9c4a-c7f2558bd688',
});
const config: DevProofConfig = {
  accounts: {
    finance: account('finance'),
    norole: account('norole'),
    otherTenant: account('otherTenant'),
    owner: account('owner'),
    sales: account('sales'),
    warehouse: account('warehouse'),
  },
  demoTenant: { legalEntityId: 'unused', tenantId },
  otherTenant: { legalEntityId: 'unused', tenantId: '2324e814-2274-41bc-92bf-10803cb30c8a' },
  shellOrigin: 'https://shell.invalid',
  storefrontApi: 'https://storefront.invalid',
  storefrontClient: Option.some(client),
};
const password = 'shopper-secret-password';
const shopperPrincipal = 'c2e1d3a6-55a0-4cf6-a6b3-6c1fbf8d0d0e';
const retailProfileId = 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b';
const customers = Schema.decodeUnknownSync(StorefrontCustomersFileSchema)({
  portal: { authBaseUrl: 'https://portal.invalid/api/portal-auth', trustedOrigin: 'https://shop.invalid' },
  retail: {
    pricedQuery: 'orchidej',
    retailProfileId,
    shopper: { email: 'shopper@example.invalid', password, principalId: shopperPrincipal },
  },
  schemaVersion: 1,
});

const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const productIds = ['c0d13f23-ec57-44f9-a10d-c43ddcaed4d9', 'd1e24f34-fd68-45fa-b21e-d54eedbfe5ea'] as const;
const variantId = '8715a75f-28d9-46e9-8be8-0d337d03672b';
const unitId = '0b9f5c1e-2f43-4c8e-9a7d-6e5b4a3c2d1f';
const item = (productId: string) => ({ link: unavailableLink, matches: [], name: 'Bílá orchidej', productId });
const pricedItem = (productId: string, prices: readonly JsonValue[]) => ({ ...item(productId), prices: [...prices] });
const price = (priced: string) => ({
  amount: '199.00',
  authority: 'DISPLAY_ONLY',
  currencyCode: 'CZK',
  evaluatedAt: '2026-12-18T10:00:00.000Z',
  outcome: 'PRICED',
  quantity: '1',
  taxBasis: 'PRE_TAX',
  unitId,
  variantId: priced,
});
const page = (items: readonly JsonValue[], extra: Readonly<Record<string, JsonValue>> = {}) => ({
  items: [...items],
  sort: 'RELEVANCE',
  state: 'results',
  total: items.length,
  ...extra,
});
// A Product Pricing holds no price for carries an empty list: unknown, never zero.
const pricedPage = (priced: boolean) =>
  page([pricedItem(productIds[0], priced ? [price(variantId)] : []), pricedItem(productIds[1], [])]);
const guestPage = page(productIds.map((id) => item(id)));
const firstPage = { items: [item(productIds[0])], nextCursor: 'opaque-next', sort: 'RELEVANCE', state: 'results' };
const secondPage = page([item(productIds[1])]);

interface Reply {
  readonly headers?: Readonly<Record<string, string>>;
  readonly json: JsonValue;
  readonly setCookie?: string;
  readonly status: number;
}
const ok = (json: JsonValue): Reply => ({ json, status: 200 });
const problem = (status: number, code: string): Reply => ({ json: { code, status }, status });
const token = ok({ access_token: 'machine', expires_in: GATEWAY_ASSERTION_TTL_SECONDS, token_type: 'Bearer' });
const cookie = '__Secure-commerce-portal.session_token=cookie-value';
const signedIn: Reply = {
  json: { outcome: 'SESSION_CREATED' },
  setCookie: `${cookie}; Path=/; Secure; HttpOnly`,
  status: 200,
};
const signedOut = ok({ outcome: 'SESSION_REVOKED' });

interface Sent {
  readonly body: string;
  readonly path: string;
  readonly session: string | undefined;
}

/** Answers each request with the next reply and records it; a request beyond the script fails the test. */
const scriptedHttp = (replies: Reply[]) => {
  const sent: Sent[] = [];
  const http = HttpClient.make((request, url) => {
    const body = Predicate.isTagged(request.body, 'Uint8Array') ? new TextDecoder().decode(request.body.body) : '';
    sent.push({
      body,
      path: `${url.host}${url.pathname}`,
      session: request.headers['ontos-customer-session'] ?? request.headers['cookie'],
    });
    const reply = replies.shift();
    if (reply === undefined) {
      return Effect.die(`Unexpected request to ${url.href}`);
    }
    const headers = new Headers();
    if (reply.setCookie !== undefined) {
      headers.append('set-cookie', reply.setCookie);
    }
    for (const [name, value] of Object.entries(reply.headers ?? {})) {
      headers.append(name, value);
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json(reply.json, { headers, status: reply.status })),
    );
  });
  return { http, sent };
};

const prove = (replies: Reply[]) =>
  Effect.gen(function* retail() {
    const { http, sent } = scriptedHttp(replies);
    yield* runRetailProof({ config, customers: Option.some(customers) }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
    const recorder = yield* ProofRecorder;
    return { checks: yield* recorder.checks, needs: yield* recorder.needsOnDev, sent };
  });

const parsed = (sent: Sent | undefined) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(sent?.body ?? '{}');
const LEAK_STEP = 'retail: no answer names the shopper or carries its session';
const leakVerdict = (checks: readonly { readonly step: string; readonly verdict: string }[]) =>
  checks.find(({ step }) => step === LEAK_STEP)?.verdict;

it.effect('proves signed-in prices, no Guest price, paging and the refusal after sign-out, printing no secret', () =>
  Effect.gen(function* fullJourney() {
    const { checks, needs, sent } = yield* prove([
      token,
      problem(401, 'CUSTOMER_SESSION_REQUIRED'),
      signedIn,
      ok(pricedPage(true)),
      ok(guestPage),
      ok(firstPage),
      ok(secondPage),
      signedOut,
      problem(401, 'CUSTOMER_SESSION_INVALID'),
      problem(401, 'CUSTOMER_SESSION_INVALID'),
    ]);
    expect(checks.map(({ step, verdict }) => [verdict, step])).toEqual([
      ['PASS', 'retail: a Retail listing without the shopper session is refused, never answered as a Guest'],
      ['PASS', 'retail: the shopper signs in at the Commerce Portal'],
      ['PASS', 'retail: the signed-in priced listing shows one-unit prices'],
      ['PASS', 'retail: the Guest listing of the same question shows no price'],
      ['PASS', 'retail: the signed-in listing continues to its next page'],
      ['PASS', LEAK_STEP],
      ['PASS', 'retail: the shopper signs out (session revoked)'],
      ['PASS', 'retail: after sign-out the next page is refused, never answered as a Guest'],
      ['PASS', 'retail: after sign-out a priced listing is refused, never answered as a Guest'],
    ]);
    expect(needs).toEqual([]);
    // The anonymous and Guest questions carry no session; every signed-in one carries the portal cookie only.
    expect(sent.map(({ session }) => session)).toEqual([
      undefined,
      undefined,
      undefined,
      cookie,
      undefined,
      cookie,
      cookie,
      cookie,
      cookie,
      cookie,
    ]);
    expect(parsed(sent[3])).toEqual({
      limit: 24,
      locale: 'cs',
      query: 'orchidej',
      retail: { marketId: client.marketId, pricing: 'one_unit', retailProfileId },
    });
    expect(parsed(sent[8])).toMatchObject({ cursor: 'opaque-next', retail: { retailProfileId } });
    const printed = JSON.stringify(checks);
    expect(printed).not.toContain(password);
    expect(printed).not.toContain('cookie-value');
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('blocks the price check without a priced Product and fails a Guest answer after sign-out', () =>
  Effect.gen(function* guestFallback() {
    const { checks, needs } = yield* prove([
      token,
      problem(401, 'CUSTOMER_SESSION_REQUIRED'),
      signedIn,
      ok(pricedPage(false)),
      ok(guestPage),
      ok(firstPage),
      ok(secondPage),
      signedOut,
      ok(secondPage),
      ok(guestPage),
    ]);
    const verdicts = Object.fromEntries(checks.map(({ step, verdict }) => [step, verdict]));
    expect(verdicts['retail: the signed-in priced listing shows one-unit prices']).toBe('BLOCKED');
    expect(verdicts['retail: after sign-out the next page is refused, never answered as a Guest']).toBe('FAIL');
    expect(verdicts['retail: after sign-out a priced listing is refused, never answered as a Guest']).toBe('FAIL');
    expect(needs).toEqual([RETAIL_CUSTOMER_NEED]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('signs the shopper out in cleanup when the in-journey sign-out was not confirmed', () =>
  Effect.gen(function* cleanup() {
    const { checks, sent } = yield* prove([
      token,
      problem(401, 'CUSTOMER_SESSION_REQUIRED'),
      signedIn,
      ok(pricedPage(true)),
      ok(guestPage),
      ok(secondPage),
      problem(503, 'AUTHORIZATION_UNAVAILABLE'),
      signedOut,
    ]);
    expect(checks.slice(-3).map(({ phase, step, verdict }) => [verdict, phase, step])).toEqual([
      ['PASS', 'storefront', LEAK_STEP],
      ['FAIL', 'storefront', 'retail: the shopper signs out (session revoked)'],
      ['PASS', 'cleanup', 'retail: shopper session signed out'],
    ]);
    const paging = checks.find(({ step }) => step === 'retail: the signed-in listing continues to its next page');
    expect(paging?.verdict).toBe('BLOCKED');
    expect(sent.filter(({ path }) => path.endsWith('/sign-out'))).toHaveLength(2);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('fails the retail leak check when an answer carries the shopper in a header or internal metadata', () =>
  Effect.gen(function* leaks() {
    const headerLeak = yield* prove([
      token,
      problem(401, 'CUSTOMER_SESSION_REQUIRED'),
      signedIn,
      { ...ok(pricedPage(true)), headers: { 'x-ontos-debug': 'shopper@example.invalid' } },
      ok(guestPage),
      ok(firstPage),
      ok(secondPage),
      signedOut,
      problem(401, 'CUSTOMER_SESSION_INVALID'),
      problem(401, 'CUSTOMER_SESSION_INVALID'),
    ]);
    expect(leakVerdict(headerLeak.checks)).toBe('FAIL');
    const metaLeak = yield* prove([
      token,
      problem(401, 'CUSTOMER_SESSION_REQUIRED'),
      signedIn,
      ok({ ...pricedPage(true), meta: { partial: true } }),
      ok(guestPage),
      ok(firstPage),
      ok(secondPage),
      signedOut,
      problem(401, 'CUSTOMER_SESSION_INVALID'),
      problem(401, 'CUSTOMER_SESSION_INVALID'),
    ]);
    expect(leakVerdict(metaLeak.checks)).toBe('FAIL');
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it('fails a priced page whose Product has no price, blocks a too large one, and needs a session refusal code', () => {
  const unpriced = { body: JSON.stringify(page([item(productIds[0])])), elapsedMs: 1, status: 200 };
  expect(judgePricedListing(unpriced).verdict).toBe('FAIL');
  const tooLarge = { body: JSON.stringify({ code: 'REQUEST_TOO_LARGE' }), elapsedMs: 1, status: 400 };
  expect(judgePricedListing(tooLarge).verdict).toBe('BLOCKED');
  const required = { body: JSON.stringify({ code: 'CUSTOMER_SESSION_REQUIRED' }), elapsedMs: 1, status: 401 };
  expect(judgeRevokedSession(required).verdict).toBe('FAIL');
});
