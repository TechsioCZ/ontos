import { NodeFileSystem } from '@effect/platform-node';
import {
  account as edgeAccount,
  accountPath as edgeAccountPath,
  loginHeaders as edgeLoginHeaders,
  logoutPath as edgeLogoutPath,
  privateReceipt as edgePrivateReceipt,
} from './business-portal.fixture.mts';
import { exact, proveStock } from './retail-policy.mts';
import { provePrices } from './retail-prices.mts';
import { decodeListing } from './portal.mts';
import { Effect, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { SecureRandom } from 'effect/crypto';
import { ownerRefused } from '../search-local/outcomes.mts';
import { previewBuyers } from './business.mts';
import { signedPreview } from './preview.mts';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { demoBearer, withSession } from './customers-setup.mts';
import {
  STOREFRONT_ACCESS_TOKEN_USE,
  STOREFRONT_API_AUDIENCE,
  GATEWAY_ASSERTION_TTL_SECONDS,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import { StorefrontClientFileSchema } from './config.mts';
import type { DevProofConfig, ProofAccount, ProofAccountKey } from './config.mts';
import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  portalEndpoint,
  PortalPersonSchema,
  RETAIL_CUSTOMER_NEED,
  StorefrontCustomersFileSchema,
} from './customers.mts';
import type { JsonBody, JsonValue } from './http.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';
import {
  judgeSameGroups,
  judgeSameProducts,
  judgePricedListing,
  judgeRevokedSession,
  runRetailProof,
} from './retail.mts';

/*
 * Fixtures of the signed-in Retail check: an inert DEV configuration on `.invalid` origins, a provisioned shopper,
 * and a scripted HTTP client that answers each request with the next reply and records what was sent.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const account = (key: ProofAccountKey): ProofAccount => ({
  email: `${key}@example.invalid`,
  expectedState: 'authenticated',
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
  demoTenant: { legalEntityId: client.sellingLegalEntityId, tenantId },
  isolationClients: [],
  otherTenant: { legalEntityId: 'unused', tenantId: '2324e814-2274-41bc-92bf-10803cb30c8a' },
  shellOrigin: 'https://shell.invalid',
  storefrontApi: 'https://storefront.invalid',
  storefrontClient: Option.some(client),
};
const password = 'shopper-secret-password';
const shopperPrincipal = 'c2e1d3a6-55a0-4cf6-a6b3-6c1fbf8d0d0e';
const retailProfileId = 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b';
const customers = Schema.decodeUnknownSync(StorefrontCustomersFileSchema)({
  portal: {
    authBaseUrl: 'https://shell.invalid/commerce-customer-context-api/api/portal-auth',
    trustedOrigin: 'https://shop.invalid',
  },
  retail: {
    pricedQuery: 'orchidej',
    retailProfileId,
    shopper: { email: 'shopper@example.invalid', password },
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
  page([pricedItem(productIds[0], priced ? [price(variantId)] : []), pricedItem(productIds[1], [])], {
    metricScope: 'MATCHING_SELECTIONS',
    sorts: ['PRICE_ASC', 'PRICE_DESC'],
  });
const guestPage = page(productIds.map((id) => item(id)));
const groupsPage = {
  categories: { items: [{ categoryId: productIds[0], link: unavailableLink, name: 'Flowers' }], state: 'ready' },
  content: {
    items: [{ contentId: 'one', language: 'cs', link: unavailableLink, name: 'Flowers', useKey: 'article' }],
    state: 'ready',
  },
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: { items: [] },
  state: 'results',
};
const exchange = (json: JsonValue) => ({ body: JSON.stringify(json), elapsedMs: 1, status: 200 });
it('rejects reordered Products and substituted public groups; empty controls cannot prove equality', () => {
  expect(judgeSameProducts(exchange(pricedPage(true)), exchange(page(productIds.toReversed().map(item)))).verdict).toBe(
    'FAIL',
  );
  for (const key of ['categories', 'content'] as const) {
    const empty = exchange({ ...groupsPage, [key]: { items: [], state: 'ready' } });
    expect(judgeSameGroups(exchange(groupsPage), empty, key).verdict).toBe('FAIL');
    expect(judgeSameGroups(empty, empty, key).verdict).toBe('BLOCKED');
  }
});

const firstPage = { items: [item(productIds[0])], nextCursor: 'opaque-next', sort: 'RELEVANCE', state: 'results' };
const secondPage = page([item(productIds[1])]);

interface Reply {
  readonly advance?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly json: JsonValue;
  readonly privateExpiry?: string;
  readonly status: number;
  readonly wrongTenant?: boolean;
}
const ok = (json: JsonValue): Reply => ({ json, status: 200 });
const orders = [ok({ ...pricedPage(true), sort: 'PRICE_ASC' }), ok({ ...pricedPage(true), sort: 'PRICE_DESC' })];
const problem = (status: number, code: string): Reply => ({ json: { code, status }, status });
const setupToken = (override: Record<string, string>) => {
  const payload = {
    aud: STOREFRONT_API_AUDIENCE,
    principal: {
      legalEntityId: client.sellingLegalEntityId,
      principalId: client.clientId,
      tenantId,
      trustedStorefrontId: client.storefrontAppId,
      trustedStorefrontResourceId: client.storefrontApplicationId,
      ...override,
    },
    tokenUse: STOREFRONT_ACCESS_TOKEN_USE,
  };
  return ok({
    access_token: `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`,
    expires_in: GATEWAY_ASSERTION_TTL_SECONDS,
    token_type: 'Bearer',
  });
};
const token = setupToken({});
const cookieValue = 'cookie-value';
const cookie = '__Secure-commerce-portal.session_token=cookie-value';
const signedIn: Reply = { headers: edgeLoginHeaders(cookie), json: { outcome: 'SESSION_CREATED' }, status: 201 };
const requiredReply = makeStorefrontProblem({ code: 'CUSTOMER_SESSION_REQUIRED' }, tenantId).pipe(
  Effect.map((json) => ({ json, status: 401 }) satisfies Reply),
);
const revokedReply = makeStorefrontProblem({ code: 'CUSTOMER_SESSION_INVALID' }, tenantId).pipe(
  Effect.map((json) => ({ json, status: 401 }) satisfies Reply),
);
const signedOut: Reply = { json: null, status: 204 };

interface Sent {
  readonly body: string;
  readonly path: string;
  readonly session: string | undefined;
}

/** Answers each request with the next reply and records it; a request beyond the script fails the test. */
const scriptedHttp = (replies: Reply[]) => {
  const sent: Sent[] = [];
  let expiry: string | undefined;
  let wrongTenant = false;
  const http = HttpClient.make((request, url) => {
    if (url.pathname === edgeAccountPath || url.pathname.endsWith('/get-session')) {
      const privateRead = url.pathname.endsWith('/get-session');
      expect(request.headers[privateRead ? 'cookie' : 'ontos-customer-session']).toBe(cookie);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          privateRead
            ? edgePrivateReceipt('shopper', expiry)
            : edgeAccount('shopper', wrongTenant ? 'foreign' : tenantId),
        ),
      );
    }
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
    const headers = new Headers({ 'x-correlation-id': tenantId });
    expiry = reply.privateExpiry;
    wrongTenant = reply.wrongTenant === true;
    headers.set('cache-control', 'no-store');
    for (const [name, value] of Object.entries(reply.headers ?? {})) {
      headers.set(name, value);
    }
    const response = HttpClientResponse.fromWeb(
      request,
      reply.status === 204
        ? new Response(null, { headers, status: 204 })
        : Response.json(reply.json, { headers, status: reply.status }),
    );
    return reply.advance === true ? TestClock.adjust('1 second').pipe(Effect.as(response)) : Effect.succeed(response);
  });
  return { http, sent };
};

const prove = (replies: Reply[]) =>
  Effect.gen(function* retail() {
    const { http, sent } = scriptedHttp(replies);
    yield* runRetailProof({ config, customers: Option.some(customers) }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provide(NodeFileSystem.layer),
      Effect.provide(SecureRandom.layerWebCrypto),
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
      yield* requiredReply,
      signedIn,
      ok({
        ...pricedPage(true),
        items: [pricedItem(productIds[0], [{ ...price(variantId), packageId: unitId }]), pricedItem(productIds[1], [])],
      }),
      ok({
        ...guestPage,
        facets: {
          items: [
            {
              key: { kind: 'brand' },
              kind: 'values',
              values: [{ count: 1, value: { brandId: variantId, kind: 'brand' } }],
            },
            {
              key: { attributeId: unitId, kind: 'attribute' },
              kind: 'values',
              values: [{ count: 1, value: { kind: 'controlled', valueId: productIds[1] } }],
            },
          ],
          state: 'ready',
        },
      }),
      ok(guestPage),
      ok(groupsPage),
      ok(groupsPage),
      ...orders,
      ok(firstPage),
      ok(secondPage),
      signedOut,
      yield* revokedReply,
      yield* revokedReply,
    ]);
    expect(checks.map(({ step, verdict }) => [verdict, step])).toEqual([
      ['PASS', 'retail: a Retail listing without the shopper session is refused, never answered as a Guest'],
      ['PASS', 'retail: the shopper signs in at the Commerce Portal'],
      ['BLOCKED', 'preview: Retail draft matches signed-in disclosure'],
      ['PASS', 'retail: the signed-in priced listing shows one-unit prices'],
      ['PASS', 'retail: the Guest listing of the same question shows no price'],
      ['PASS', 'retail: pricing preserves Product order'],
      ['PASS', 'retail: same categories as Guest'],
      ['PASS', 'retail: same content as Guest'],
      ['PASS', 'retail: comparable prices'],
      ['PASS', 'retail: one page offers price orders'],
      ['BLOCKED', 'retail: above one page refuses prices'],
      ['BLOCKED', 'retail: price facet bounds'],
      ['BLOCKED', 'retail: PRICE_ASC'],
      ['PASS', 'retail: PRICE_ASC unknown last'],
      ['BLOCKED', 'retail: PRICE_DESC'],
      ['PASS', 'retail: PRICE_DESC unknown last'],
      ['BLOCKED', 'retail: inclusive price range'],
      ['BLOCKED', 'retail: policy matrix'],
      ['PASS', 'retail: the signed-in listing continues to its next page'],
      ['PASS', 'retail: the shopper signs out (session revoked)'],
      ['PASS', 'retail: after sign-out the next page is refused, never answered as a Guest'],
      ['PASS', 'retail: after sign-out a priced listing is refused, never answered as a Guest'],
      ['PASS', LEAK_STEP],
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
      undefined,
      cookie,
      cookie,
      cookie,
      cookie,
      cookie,
      cookie,
      cookie,
      cookie,
    ]);
    expect(parsed(sent[3])).toEqual({
      facets: true,
      limit: 24,
      locale: 'cs',
      query: 'orchidej',
      retail: { marketId: client.marketId, pricing: 'one_unit', retailProfileId },
    });
    expect(parsed(sent[13])).toMatchObject({ cursor: 'opaque-next', retail: { retailProfileId } });
    const printed = JSON.stringify(checks);
    expect(printed).not.toContain(password);
    expect(printed).not.toContain(cookieValue);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('blocks the price check without a priced Product and fails a Guest answer after sign-out', () =>
  Effect.gen(function* guestFallback() {
    const { checks, needs } = yield* prove([
      token,
      yield* requiredReply,
      signedIn,
      ok(pricedPage(false)),
      ok(guestPage),
      ok(guestPage),
      ok(groupsPage),
      ok(groupsPage),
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
      yield* requiredReply,
      signedIn,
      ok(pricedPage(true)),
      ok(guestPage),
      ok(guestPage),
      ok(groupsPage),
      ok(groupsPage),
      ...orders,
      ok(secondPage),
      problem(503, 'AUTHORIZATION_UNAVAILABLE'),
      signedOut,
    ]);
    expect(checks.slice(-3).map(({ phase, step, verdict }) => [verdict, phase, step])).toEqual([
      ['FAIL', 'storefront', 'retail: the shopper signs out (session revoked)'],
      ['PASS', 'storefront', LEAK_STEP],
      ['PASS', 'cleanup', 'retail: shopper session signed out'],
    ]);
    const paging = checks.find(({ step }) => step === 'retail: the signed-in listing continues to its next page');
    expect(paging?.verdict).toBe('BLOCKED');
    expect(sent.filter(({ path }) => path.endsWith(edgeLogoutPath))).toHaveLength(2);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('fails and revokes a shopper cookie when the account belongs to another tenant', () =>
  Effect.gen(function* foreignShopper() {
    const { checks, sent } = yield* prove([token, yield* requiredReply, { ...signedIn, wrongTenant: true }, signedOut]);
    expect(checks.map(({ verdict }) => verdict)).toEqual(['PASS', 'FAIL', 'PASS']);
    expect(sent.at(-1)?.path.endsWith(edgeLogoutPath)).toBe(true);
    expect(sent.at(-1)?.session).toBe(cookie);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('rejects anonymous identity headers without printing them', () =>
  Effect.gen(function* anonymousIdentity() {
    const { checks } = yield* prove([
      token,
      { ...(yield* requiredReply), headers: { 'x-debug': shopperPrincipal } },
      problem(401, 'DENIED'),
    ]);
    expect(checks[0]?.verdict).toBe('FAIL');
    expect(JSON.stringify(checks)).not.toContain(shopperPrincipal);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

for (const extra of [{ items: [] }, { total: 0 }, { principalId: shopperPrincipal }]) {
  it.effect(`rejects anonymous refusal with ${Object.keys(extra).join(',')}`, () =>
    Effect.gen(function* anonymousLeak() {
      const denied = yield* requiredReply;
      const { checks } = yield* prove([
        token,
        { ...denied, json: { ...denied.json, ...extra } },
        problem(401, 'DENIED'),
      ]);
      expect(checks[0]?.verdict).toBe('FAIL');
    }).pipe(Effect.provide(ProofRecorderLive)),
  );
}

for (const position of [0, 1]) {
  it.effect(`does not credit missing-provider INVALID when expiry occurs during replay ${String(position + 1)}`, () =>
    Effect.gen(function* expiresDuringReplay() {
      const denied = yield* revokedReply;
      const expiresAt = '1970-01-01T00:00:01.000Z';
      const { checks } = yield* prove([
        token,
        yield* requiredReply,
        { ...signedIn, privateExpiry: expiresAt },
        ok(pricedPage(true)),
        ok(guestPage),
        ok(guestPage),
        ok(groupsPage),
        ok(groupsPage),
        ...orders,
        ok(firstPage),
        ok(secondPage),
        signedOut,
        { ...denied, advance: position === 0 },
        { ...denied, advance: position === 1 },
      ]);
      expect(checks.filter(({ step }) => step.includes('after sign-out')).map(({ verdict }) => verdict)).toEqual([
        position === 0 ? 'FAIL' : 'PASS',
        'FAIL',
      ]);
      expect(JSON.stringify(checks)).not.toContain(expiresAt);
    }).pipe(Effect.provide(ProofRecorderLive)),
  );
}

for (const position of [0, 1]) {
  it.effect(`rejects a session leak in revoked response ${String(position + 1)} even on the expected 401`, () =>
    Effect.gen(function* revokedLeak() {
      const denied = yield* revokedReply;
      const answers: Reply[] = [denied, denied];
      answers[position] = { ...denied, headers: { 'x-debug': cookieValue } };
      const { checks } = yield* prove([
        token,
        yield* requiredReply,
        signedIn,
        ok(pricedPage(true)),
        ok(guestPage),
        ok(guestPage),
        ok(groupsPage),
        ok(groupsPage),
        ...orders,
        ok(firstPage),
        ok(secondPage),
        signedOut,
        ...answers,
      ]);
      expect(leakVerdict(checks)).toBe('FAIL');
    }).pipe(Effect.provide(ProofRecorderLive)),
  );
}

it.effect('fails the retail leak check when an answer carries the shopper in a header or internal metadata', () =>
  Effect.gen(function* leaks() {
    const headerLeak = yield* prove([
      token,
      yield* requiredReply,
      signedIn,
      { ...ok(pricedPage(true)), headers: { 'x-ontos-debug': 'shopper@example.invalid' } },
      ok(guestPage),
      ok(guestPage),
      ok(groupsPage),
      ok(groupsPage),
      ...orders,
      ok(firstPage),
      ok(secondPage),
      signedOut,
      yield* revokedReply,
      yield* revokedReply,
    ]);
    expect(leakVerdict(headerLeak.checks)).toBe('FAIL');
    const metaLeak = yield* prove([
      token,
      yield* requiredReply,
      signedIn,
      ok({ ...pricedPage(true), meta: { partial: true } }),
      ok(guestPage),
      ok(guestPage),
      ok(groupsPage),
      ok(groupsPage),
      ok(firstPage),
      ok(secondPage),
      signedOut,
      yield* revokedReply,
      yield* revokedReply,
    ]);
    expect(leakVerdict(metaLeak.checks)).toBe('FAIL');
  }).pipe(Effect.provide(ProofRecorderLive)),
);

for (const [label, contaminated] of [
  [
    'nested unexpected field',
    ok(page([{ ...item(productIds[0]), link: { ...unavailableLink, principalId: shopperPrincipal } }])),
  ],
  ['public ID in debug header', { ...ok(guestPage), headers: { 'x-product': productIds[0] } }],
  ['public ID in text', ok(page([{ ...item(productIds[0]), name: productIds[0] }]))],
  ['session in public text', ok(page([{ ...item(productIds[0]), name: cookieValue }]))],
  ['Principal in public text', ok(page([{ ...item(productIds[0]), name: `Flowers ${shopperPrincipal}` }]))],
  ['Principal in debug header', { ...ok(guestPage), headers: { 'x-debug': `user=${shopperPrincipal}` } }],
  ['identity header', { ...ok(guestPage), headers: { 'x-principal-id': shopperPrincipal } }],
  ['profile in a header', { ...ok(guestPage), headers: { 'x-debug': retailProfileId } }],
] as const) {
  it.effect(`rejects disclosure: ${label}`, () =>
    Effect.gen(function* disclosure() {
      const { checks } = yield* prove([
        token,
        yield* requiredReply,
        signedIn,
        ok(pricedPage(true)),
        contaminated,
        ok(guestPage),
        ok(groupsPage),
        ok(groupsPage),
        ...orders,
        ok(firstPage),
        ok(secondPage),
        signedOut,
        yield* revokedReply,
        yield* revokedReply,
      ]);
      expect(leakVerdict(checks)).toBe('FAIL');
    }).pipe(Effect.provide(ProofRecorderLive)),
  );
}

it('fails a priced page whose Product has no price, blocks a too large one, and needs a session refusal code', () => {
  const unpriced = { body: JSON.stringify(page([item(productIds[0])])), elapsedMs: 1, status: 200 };
  expect(judgePricedListing(unpriced).verdict).toBe('FAIL');
  const tooLarge = { body: JSON.stringify({ code: 'REQUEST_TOO_LARGE' }), elapsedMs: 1, status: 413 };
  expect(judgePricedListing(tooLarge).verdict).toBe('BLOCKED');
  const required = { body: JSON.stringify({ code: 'CUSTOMER_SESSION_REQUIRED' }), elapsedMs: 1, status: 401 };
  expect(judgeRevokedSession(required, 'PASS', false).verdict).toBe('FAIL');
});

it.effect('only a clean invalid-session refusal after successful access demonstrates revocation', () =>
  Effect.gen(function* revokeControls() {
    const expired = yield* makeStorefrontProblem({ code: 'CUSTOMER_SESSION_EXPIRED' }, tenantId);
    const invalid = { ...exchange((yield* revokedReply).json), status: 401 };
    expect(judgeRevokedSession(invalid, 'PASS', false).verdict).toBe('PASS');
    expect(judgeRevokedSession(invalid, 'FAIL', false).verdict).toBe('FAIL');
    expect(judgeRevokedSession(invalid, 'BLOCKED', false).verdict).toBe('FAIL');
    expect(judgeRevokedSession(invalid, 'PASS', true).verdict).toBe('FAIL');
    expect(judgeRevokedSession({ ...exchange(expired), status: 401 }, 'PASS', false).verdict).toBe('FAIL');
  }),
);

const liveOrder = ['PRODUCTS', 'CATEGORIES', 'CONTENT'];
const draftOrder = liveOrder.toReversed();
const [privateId] = productIds;
const control = ok({
  categories: { items: [], state: 'ready' },
  content: { items: [], state: 'ready' },
  groupOrder: liveOrder,
  products: { items: [item(privateId)], total: 1 },
  state: 'results',
});
const side = { groupOrder: liveOrder, productIds: [privateId], total: 1 };

const refusal = problem(403, 'PROFILE_ACCESS_DENIED');
const deniedReceipt = problem(403, 'STOREFRONT_NOT_PERMITTED');
const liveRevisionId = '2c5a3f0e-7d1b-4e8a-9c6f-1b2d3e4f5a6b';
const previewRun = (
  kind: 'retail' | 'buyer' | 'revoked',
  replies: Reply[],
  foreign = deniedReceipt,
  replay = deniedReceipt,
  permission = true,
  revision = deniedReceipt,
) =>
  Effect.gen(function* preview() {
    const buyer = kind === 'buyer' && permission;
    if (buyer) {
      replies.splice(1, 0, foreign, revision);
      replies.push(replay);
    }
    const { http, sent } = scriptedHttp(replies);
    const retail = kind === 'retail';
    const channel = retail ? 'B2C' : 'B2B';
    const selection = retail
      ? { retailProfileId }
      : {
          counterpartyId: shopperPrincipal,
          other: {
            caller: {
              bearer: Redacted.make('machine'),
              channel: 'B2B' as const,
              session: Option.some(Redacted.make('other')),
              storefrontApi: config.storefrontApi,
            },
            counterpartyId: retailProfileId,
          },
          privateProduct: privateId,
          revoked: kind === 'revoked',
        };
    const draft = {
      authorize: () =>
        permission
          ? Effect.succeed(Redacted.make('receipt-secret'))
          : Effect.fail(
              ownerRefused('storefront', 'authorize', 'commerce-search', 'StaffPreviewAuthorizeForbiddenProblem'),
            ),
      live: liveOrder,
      liveRevisionId,
      proposed: draftOrder,
      revisionId: variantId,
      sellingLegalEntityId: client.sellingLegalEntityId,
      storefrontAppId: client.storefrontAppId,
    };
    yield* signedPreview({
      caller: {
        bearer: Redacted.make('machine'),
        channel,
        session: Option.some(Redacted.make(cookie)),
        storefrontApi: config.storefrontApi,
      },
      client,
      draft: Option.some(draft),
      locale: 'cs',
      query: 'test',
      selection,
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
    if (!permission) {
      return yield* (yield* ProofRecorder).checks;
    }
    expect(sent.map((request) => request.session)).toEqual(
      buyer ? [cookie, 'other', cookie, cookie, cookie] : [cookie, cookie],
    );
    if (buyer) {
      expect(parsed(sent[1])).toMatchObject({ b2b: { counterpartyId: retailProfileId }, revisionId: variantId });
      const other = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))(
        sent[2]?.body ?? '{}',
      );
      expect({ ...other, revisionId: variantId }).toEqual(parsed(sent[3]));
      expect(other).toMatchObject({ revisionId: liveRevisionId });
      expect(parsed(sent[4])).toEqual(parsed(sent[3]));
    }
    expect(parsed(sent[buyer ? 3 : 1])).toMatchObject(
      retail ? { retail: { retailProfileId } } : { b2b: { counterpartyId: shopperPrincipal } },
    );
    return yield* (yield* ProofRecorder).checks;
  });
const comparison = ok({ live: side, proposed: { ...side, groupOrder: draftOrder }, state: 'comparison' });
const leak = ok({ live: side, proposed: { ...side, groupOrder: draftOrder, total: 2 }, state: 'comparison' });
for (const [kind, step] of [
  ['retail', 'preview: Retail draft matches signed-in disclosure'],
  ['buyer', 'preview: buyer A draft shows only A’s private Product'],
  ['revoked', 'preview: revoked buyer A refused without Guest fallback'],
] as const) {
  it.effect(`passes the control and fails a leaked count or Guest fallback: ${step}`, () =>
    Effect.gen(function* named() {
      const revoked = kind === 'revoked';
      yield* previewRun(kind, revoked ? [refusal, refusal] : [control, comparison]);
      const checks = yield* previewRun(kind, revoked ? [refusal, comparison] : [control, leak]);
      expect(checks.filter((row) => row.step === step)).toMatchObject([
        { step, verdict: 'PASS' },
        { step, verdict: 'FAIL' },
      ]);
    }).pipe(Effect.provide(ProofRecorderLive), Effect.provide(SecureRandom.layerWebCrypto)),
  );
}

const buyerCheck = 'preview: buyer A draft shows only A’s private Product';
const foreignCheck = 'preview: company B cannot use A’s receipt';
const replayCheck = 'preview: buyer A cannot replay the receipt';
const revisionCheck = 'preview: A’s receipt cannot preview another revision';
const changedSide = { ...side, groupOrder: draftOrder };
for (const [name, proposed] of [
  ['ignored draft', side],
  ['foreign Product', { ...changedSide, productIds: [variantId] }],
  ['foreign price', { ...changedSide, prices: [123] }],
] as const) {
  it.effect(`fails buyer preview for ${name}`, () =>
    Effect.gen(function* leakCheck() {
      const checks = yield* previewRun('buyer', [control, ok({ live: side, proposed, state: 'comparison' })]);
      expect(checks).toMatchObject([
        { step: foreignCheck, verdict: 'PASS' },
        { step: revisionCheck, verdict: 'PASS' },
        { step: replayCheck, verdict: 'PASS' },
        { step: buyerCheck, verdict: 'FAIL' },
      ]);
    }).pipe(Effect.provide(ProofRecorderLive), Effect.provide(SecureRandom.layerWebCrypto)),
  );
}
it.effect('fails foreign use, another revision and replay independently of the valid preview', () =>
  Effect.gen(function* receipts() {
    const checks = yield* previewRun('buyer', [control, comparison], comparison, comparison, true, comparison);
    expect(checks).toMatchObject([
      { step: foreignCheck, verdict: 'FAIL' },
      { step: revisionCheck, verdict: 'FAIL' },
      { step: replayCheck, verdict: 'FAIL' },
      { step: buyerCheck, verdict: 'PASS' },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive), Effect.provide(SecureRandom.layerWebCrypto)),
);
it.effect('names the missing B2B staff right', () =>
  Effect.gen(function* denied() {
    const checks = yield* previewRun('buyer', [control], deniedReceipt, deniedReceipt, false);
    expect(checks).toMatchObject([
      {
        expected: 'commerce.search.preview.authorize on --customers b2b.client storefront',
        step: buyerCheck,
        verdict: 'BLOCKED',
      },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive), Effect.provide(SecureRandom.layerWebCrypto)),
);

const person = Schema.decodeUnknownSync(PortalPersonSchema)({
  email: 'buyer@example.invalid',
  password,
  principalId: shopperPrincipal,
});
const people = { administrator: person, buyerB: person, languageTag: 'cs' };
for (const [missing, b2b] of [
  ['b2b.client', { ...people, buyerA: person }],
  ['b2b.buyerA', { ...people, client }],
] as const) {
  it.effect(`blocks buyer preview for missing ${missing}`, () =>
    Effect.gen(function* absent() {
      expect(Option.isNone(yield* previewBuyers(Option.some({ ...customers, b2b })))).toBe(true);
      expect(yield* (yield* ProofRecorder).checks).toMatchObject([
        { expected: `--customers ${missing}`, step: buyerCheck, verdict: 'BLOCKED' },
      ]);
    }).pipe(Effect.provide(ProofRecorderLive)),
  );
}

const lowerAmount = '198.999999999999999999';
const expensive = pricedItem(productIds[0], [price(variantId)]);
const cheap = pricedItem(productIds[1], [price(variantId), { ...price(productIds[1]), amount: lowerAmount }]);
const unknown = pricedItem(unitId, []);
const priceFacet = (max: string) => ({
  items: [{ currencyCode: 'CZK', key: { kind: 'price' }, kind: 'range', max, min: lowerAmount, unitId }],
  state: 'ready',
});
const witness = page([unknown, expensive, cheap], {
  facets: priceFacet('199'),
  metricScope: 'MATCHING_SELECTIONS',
  sorts: ['PRICE_ASC', 'PRICE_DESC'],
});
const wide = page(
  Array.from({ length: 24 }, (_v, i) => item(`c0d13f23-ec57-44f9-a10d-${String(i).padStart(12, '0')}`)),
  { nextCursor: 'more', sorts: ['RELEVANCE'], total: 25 },
);
const priceRun = (wrong: string) =>
  Effect.gen(function* run() {
    const facets = priceFacet(wrong === 'facet' ? '200' : '199');
    const baseline = Option.getOrThrow(decodeListing(exchange({ ...witness, facets }).body));
    // `swap` keeps the unpriced Product last but swaps the priced ones: only the order check names it.
    const descending = wrong === 'swap' ? [cheap, expensive, unknown] : [expensive, cheap, unknown];
    const replies = [
      exchange(page([expensive])),
      exchange(wide),
      { body: JSON.stringify({ code: 'REQUEST_TOO_LARGE' }), elapsedMs: 1, status: wrong === 'limit' ? 400 : 413 },
      exchange(page(wrong === 'asc' ? witness.items : [cheap, expensive, unknown], { sort: 'PRICE_ASC' })),
      exchange(page(wrong === 'desc' ? witness.items : descending, { sort: 'PRICE_DESC' })),
      exchange(page(wrong === 'range' ? [cheap, expensive] : [expensive])),
    ];
    yield* provePrices(
      baseline,
      () => Effect.succeed(Option.getOrThrow(Option.fromUndefinedOr(replies.shift()))),
      ['narrow', 'wide'],
      {},
    );
    const recorder = yield* ProofRecorder;
    return Object.fromEntries((yield* recorder.checks).map(({ step, verdict }) => [step, verdict]));
  }).pipe(Effect.provide(ProofRecorderLive));
it.effect(
  'checks decimal minima, unknown last, both orders, facet bounds, range and the broad refusal independently',
  () =>
    Effect.gen(function* evidence() {
      const good = yield* priceRun('');
      expect(Object.values(good)).toEqual(Array.from({ length: 10 }, () => 'PASS'));
      for (const [wrong, failed] of [
        ['asc', ['PRICE_ASC', 'PRICE_ASC unknown last']],
        ['desc', ['PRICE_DESC', 'PRICE_DESC unknown last']],
        ['swap', ['PRICE_DESC']],
        ['range', ['inclusive price range']],
        ['limit', ['above one page refuses prices']],
        ['facet', ['price facet bounds']],
      ] as const) {
        const verdicts = Object.entries(yield* priceRun(wrong)).filter(([, verdict]) => verdict !== 'PASS');
        expect(verdicts).toEqual(failed.map((label) => [`retail: ${label}`, 'FAIL']));
      }
    }),
);

const stockRun = (scope: 'PRODUCT_LEVEL' | 'MATCHING_SELECTIONS', fault: string) =>
  Effect.gen(function* stockProof() {
    const stocked = { available: { amount: '2', unitId }, state: 'IN_STOCK', variantId };
    const empty = { available: { amount: '0', unitId }, state: 'OUT_OF_STOCK', variantId: productIds[1] };
    const product = { ...cheap, stock: { state: 'IN_STOCK', variants: [stocked, empty] } };
    const matching = { ...product, prices: [price(variantId)], stock: { state: 'IN_STOCK', variants: [stocked] } };
    const stockControl = page([product], { metricScope: scope });
    const expected = scope === 'PRODUCT_LEVEL' ? product : matching;
    const response = exchange(
      page([expected], {
        facets: {
          items: [
            {
              key: { kind: 'category' },
              kind: 'values',
              values: [{ count: 1, value: { categoryId: productIds[0], kind: 'category' } }],
            },
          ],
          state: 'ready',
        },
        metricScope: scope,
      }),
    );
    const answers = [
      exchange(stockControl),
      fault === 'lines' ? exchange(stockControl) : response,
      fault === 'range' ? exchange(page([])) : response,
      fault === 'count' ? exchange(page([])) : response,
    ];
    const read = () => {
      if (fault === 'budget' || fault === 'other') {
        return Effect.succeed({
          ...exchange({ code: fault === 'budget' ? 'STOREFRONT_CONFIGURATION_UNAVAILABLE' : 'OTHER' }),
          status: 503,
        });
      }
      return Effect.succeed(Option.getOrThrow(Option.fromUndefinedOr(answers.shift())));
    };
    yield* proveStock(read, client.marketId, scope, '', Option.getOrThrow(decodeListing(exchange(stockControl).body)));
    const recorder = yield* ProofRecorder;
    return Object.fromEntries((yield* recorder.checks).map(({ step, verdict }) => [step, verdict]));
  }).pipe(Effect.provide(ProofRecorderLive), Effect.provideService(HttpClient.HttpClient, scriptedHttp([]).http));
it.effect(
  'stock removes the cheaper unavailable Variant only at matching scope; only the declared refusal blocks',
  () =>
    Effect.gen(function* stock() {
      const matching = 'MATCHING_SELECTIONS';
      for (const scope of [matching, 'PRODUCT_LEVEL'] as const) {
        expect(Object.values(yield* stockRun(scope, ''))).toEqual(['PASS', 'PASS', 'PASS', 'PASS']);
      }
      expect((yield* stockRun(matching, 'lines'))['retail: stock selects Variant lines']).toBe('FAIL');
      expect((yield* stockRun(matching, 'range'))['retail: stock before price range']).toBe('FAIL');
      expect((yield* stockRun(matching, 'count'))['retail: prospective stock and price facet count']).toBe('FAIL');
      const combined = 'retail: stock preserves priced Products';
      expect((yield* stockRun(matching, 'budget'))[combined]).toBe('BLOCKED');
      expect((yield* stockRun(matching, 'other'))[combined]).toBe('FAIL');
    }),
);

const exactRun = (fault: string) =>
  Effect.gen(function* exactProof() {
    const original = Option.getOrThrow(decodeListing(exchange(witness).body));
    const hit = { ...item(productIds[1]), exactTarget: { kind: 'variant', variantId } };
    const plain = exchange(page([hit]));
    const priced = exchange(
      page([
        {
          ...hit,
          prices: [{ ...price(variantId), amount: fault === 'minimum' ? lowerAmount : '199.00' }],
        },
      ]),
    );
    const unpriced = (body: JsonBody) => (body['query'] === 'SKU' ? plain : exchange(page([])));
    yield* exact(
      (body) => Effect.succeed(body['retail'] === undefined ? priced : unpriced(body)),
      fault === 'missing' ? ['broad'] : ['broad', 'SKU'],
      original,
      '',
      {},
    );
    const recorder = yield* ProofRecorder;
    return (yield* recorder.checks)[0]?.verdict;
  }).pipe(Effect.provide(ProofRecorderLive), Effect.provideService(HttpClient.HttpClient, scriptedHttp([]).http));
it.effect('the unpriced exact SKU controls the target and a cheaper sibling cannot supply its price', () =>
  Effect.gen(function* sku() {
    expect(yield* exactRun('')).toBe('PASS');
    expect(yield* exactRun('minimum')).toBe('FAIL');
    expect(yield* exactRun('missing')).toBe('BLOCKED');
  }),
);

const setupPerson = {
  email: 'buyer@example.invalid',
  inboxPassword: Redacted.make('unused'),
  password: Redacted.make(password),
  role: 'buyerA',
  verified: true,
} as const;
for (const reply of [problem(503, 'AUTHORIZATION_UNAVAILABLE'), ok({}), signedOut]) {
  it.effect(`requires confirmed setup sign-out: ${String(reply.status)} ${String(reply === signedOut)}`, () =>
    Effect.gen(function* cleanup() {
      for (const fail of [true, false]) {
        const { http, sent } = scriptedHttp([signedIn, reply]);
        const result = yield* withSession(
          { bearer: Effect.succeed(Redacted.make('setup-client')), config, portal: portalEndpoint(customers) },
          setupPerson,
          () => (fail ? Effect.fail('action failed') : Effect.void),
        ).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.result);
        expect(sent.at(-1)?.path.endsWith(edgeLogoutPath)).toBe(true);
        expect(sent.at(-1)?.session).toBe(cookie);
        if (Result.isFailure(result)) {
          if (reply === signedOut) {
            expect(result.failure).toBe('action failed');
          } else {
            expect(result.failure).toMatchObject({ message: 'FAIL: buyerA session revocation not confirmed.' });
          }
        }
        expect(Result.isSuccess(result)).toBe(!fail && reply === signedOut);
      }
    }),
  );
}

const binding = { demoClient: client.clientId, demoShop: client.storefrontAppId };
const demoConfig = { ...config, demoTenant: { legalEntityId: client.sellingLegalEntityId, tenantId } };
it.effect('requires an edge-accepted Demo listing and rejects another valid client before setup writes', () =>
  Effect.gen(function* bindingChecks() {
    for (const expected of [
      { ...binding, demoShop: 'other-shop' },
      { ...binding, demoClient: shopperPrincipal },
    ]) {
      const { http, sent } = scriptedHttp([]);
      expect(
        yield* Effect.isFailure(
          demoBearer(demoConfig, client, expected).pipe(Effect.provideService(HttpClient.HttpClient, http)),
        ),
      ).toBe(true);
      expect(sent).toHaveLength(0);
    }
    for (const field of [
      'tenantId',
      'legalEntityId',
      'principalId',
      'trustedStorefrontId',
      'trustedStorefrontResourceId',
    ]) {
      const { http, sent } = scriptedHttp([setupToken({ [field]: shopperPrincipal })]);
      expect(
        yield* Effect.isFailure(
          demoBearer(demoConfig, client, binding).pipe(Effect.provideService(HttpClient.HttpClient, http)),
        ),
      ).toBe(true);
      expect(sent).toHaveLength(1);
    }
    for (const reply of [ok(guestPage), problem(401, 'UNAUTHORIZED'), ok({})]) {
      const { http, sent } = scriptedHttp([setupToken({}), reply]);
      expect(
        yield* Effect.isSuccess(
          demoBearer(demoConfig, client, binding).pipe(Effect.provideService(HttpClient.HttpClient, http)),
        ),
      ).toBe(reply.json === guestPage);
      expect(sent).toHaveLength(2);
    }
  }),
);
