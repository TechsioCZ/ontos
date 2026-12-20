import { NodeFileSystem } from '@effect/platform-node';
import {
  account as edgeAccount,
  created as edgeCreated,
  logoutPath as edgeLogoutPath,
  privateReceipt as edgePrivateReceipt,
  revoked as edgeRevoked,
} from './business-portal.fixture.mts';
import { Clock, Duration, Effect, Fiber, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { ownerRefused } from '../search-local/outcomes.mts';
import { openShellClient } from '../search-local/session.mts';
import {
  NOTICE_DUE_NEED,
  NOTICE_KEY_NEED,
  awaitNotice,
  businessQuestion,
  judgeBuyerReplay,
  judgeCompanyCursor,
  judgeExactListing,
  judgeGroups,
  judgePrivateAnswer,
  judgeStrictBody,
  judgeFinds,
  judgeHidden,
  judgeLikeUnknown,
  judgeNotice,
  judgeRaceBuyer,
  judgeRefused,
  previewBuyers,
  requestCompanyReconcile,
  runBusinessProof,
} from './business.mts';
import { isolatedPair, matchesMarket, matchesBinding } from './business-pair.mts';
import { StorefrontClientFileSchema } from './config.mts';
import type { DevProofConfig, ProofAccount, ProofAccountKey } from './config.mts';
import { BUSINESS_CUSTOMERS_NEED, BusinessPairSchema } from './customers.mts';
import type { Exchange, JsonValue } from './http.mts';
import type { ProjectionOperator } from './projection.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';

/*
 * The business-buyer check's judgements on fixture answers of the storefront contract: what a company's buyer, another
 * company and a Guest are each allowed to learn of company A's private Product.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const account = (key: ProofAccountKey): ProofAccount => ({
  email: `${key}@example.invalid`,
  expectedState: 'authenticated',
  password: Redacted.make('unused'),
  principalId: key,
  tenantId,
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
  isolationClients: [],
  otherTenant: { legalEntityId: 'unused', tenantId: '2324e814-2274-41bc-92bf-10803cb30c8a' },
  shellOrigin: 'https://shell.invalid',
  storefrontApi: 'https://storefront.invalid',
  storefrontClient: Option.none(),
};
const shared = 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9';
const hidden = 'd1e24f34-fd68-45fa-b21e-d54eedbfe5ea';
const hiddenWord = 'alfazkghijvb';
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const item = (productId: string, name = 'Šroubovák nerezový alfazkghijua') => ({
  link: unavailableLink,
  matches: [],
  name,
  productId,
});
const answer = (status: number, json: JsonValue): Exchange => ({ body: JSON.stringify(json), elapsedMs: 1, status });
const listing = (ids: readonly string[], extra: Readonly<Record<string, JsonValue>> = {}) =>
  answer(200, { items: ids.map((id) => item(id)), sort: 'RELEVANCE', state: 'results', total: ids.length, ...extra });
const suggestions = (ids: readonly string[]) =>
  answer(200, {
    groups: ids.length === 0 ? [] : [{ group: 'PRODUCTS', items: ids.map((id) => item(id)) }],
    state: 'suggestions',
  });
const refused = (code: string, correlationId: string, status = 403) =>
  answer(status, { code, correlationId, status, title: code.toLowerCase().replaceAll('_', ' ') });
const categoryFacet = (count: number) => ({
  facets: {
    items: [
      {
        key: { kind: 'category' },
        kind: 'values',
        values: [{ count, value: { categoryId: 'e29a7891-69c0-47e3-a14a-fab9c5e1b4e1', kind: 'category' } }],
      },
    ],
    state: 'ready',
  },
});

it('judges buyer A during G5: unchanged, declared unavailable or live with the same Products; never the withdrawn one', () => {
  const baseline = listing([shared, hidden]);
  const withdrawn = 'e2f35a45-0e79-46fb-c32e-e65ffecaf6fb';
  const unavailable = answer(503, {
    code: 'SEARCH_UNAVAILABLE',
    correlationId: 'x',
    retryable: true,
    status: 503,
    title: 'search unavailable',
  });
  expect(judgeRaceBuyer(baseline, listing([shared, hidden]), [withdrawn])).toBe('same');
  expect(judgeRaceBuyer(baseline, unavailable, [withdrawn])).toBe('unavailable');
  // A live decided page withholds its total; it still lists exactly the baseline's Products.
  expect(
    judgeRaceBuyer(
      baseline,
      answer(200, { items: [item(hidden), item(shared)], sort: 'RELEVANCE', state: 'results' }),
      [withdrawn],
    ),
  ).toBe('live');
  expect(judgeRaceBuyer(baseline, listing([shared, hidden, withdrawn]), [withdrawn])).toBe('shown');
  expect(judgeRaceBuyer(baseline, { ...unavailable, body: `${unavailable.body}${withdrawn}` }, [withdrawn])).toBe(
    'shown',
  );
  expect(judgeRaceBuyer(baseline, listing([shared]), [withdrawn])).toBe('drift');
  expect(judgeRaceBuyer(baseline, listing([]), [withdrawn])).toBe('drift');
  expect(judgeRaceBuyer(baseline, refused('SEARCH_UNAVAILABLE', 'x', 500), [withdrawn])).toBe('drift');
  expect(judgeRaceBuyer(baseline, refused('PROFILE_ACCESS_DENIED', 'x'), [withdrawn])).toBe('drift');
});

it('finds the private Product only when the route names it', () => {
  expect(judgeFinds('listing', listing([shared, hidden]), hidden).verdict).toBe('PASS');
  expect(judgeFinds('suggestions', suggestions([hidden]), hidden).verdict).toBe('PASS');
  expect(judgeFinds('listing', listing([shared]), hidden).verdict).toBe('FAIL');
  expect(judgeFinds('listing', refused('SEARCH_UNAVAILABLE', 'x', 503), hidden).verdict).toBe('FAIL');
});

it('passes a hidden Product only when no answer names it and a listing is complete without a facet count above it', () => {
  const values = [hidden, hiddenWord];
  expect(judgeHidden('listing', listing([]), values, false).verdict).toBe('PASS');
  expect(judgeHidden('suggestions', suggestions([]), values, false).verdict).toBe('PASS');
  // Named by its ID, by its word, or counted by a facet: B would learn it exists.
  expect(judgeHidden('listing', listing([hidden]), values, false).verdict).toBe('FAIL');
  const byWord = answer(200, {
    items: [item(shared, `Šroubovák ${hiddenWord}`)],
    sort: 'RELEVANCE',
    state: 'results',
    total: 1,
  });
  expect(judgeHidden('listing', byWord, values, false).verdict).toBe('FAIL');
  expect(judgeHidden('listing', listing([], categoryFacet(1)), values, false).verdict).toBe('FAIL');
  // An incomplete listing cannot prove absence.
  expect(judgeHidden('listing', listing([], { total: 3 }), values, false).verdict).toBe('FAIL');
  // Only a Guest may be refused the Channel instead; a company's buyer may not.
  const channel = refused('STOREFRONT_CHANNEL_FORBIDDEN', 'x');
  expect(judgeHidden('listing', channel, values, true).verdict).toBe('PASS');
  expect(judgeHidden('listing', channel, values, false).verdict).toBe('FAIL');
  // Internal metadata disclosed beside an otherwise clean answer is a leak too.
  expect(judgeHidden('listing', listing([], { meta: { partial: true } }), values, false).verdict).toBe('FAIL');
});

it('lists exactly the expected Products, completely', () => {
  expect(judgeExactListing(listing([shared]), [shared]).verdict).toBe('PASS');
  expect(judgeExactListing(listing([shared, hidden]), [shared]).verdict).toBe('FAIL');
  expect(judgeExactListing(listing([shared], { nextCursor: 'more', total: 2 }), [shared]).verdict).toBe('FAIL');
  expect(judgeExactListing(listing([shared], categoryFacet(2)), [shared]).verdict).toBe('FAIL');
});

it('accepts only PROFILE_ACCESS_DENIED after a revocation, never a Guest answer', () => {
  const denied = refused('PROFILE_ACCESS_DENIED', 'a');
  expect(judgeRefused([denied, denied], [hidden]).verdict).toBe('PASS');
  expect(judgeRefused([denied, listing([shared])], [hidden]).verdict).toBe('FAIL');
  expect(judgeRefused([refused('CUSTOMER_SESSION_INVALID', 'a', 401)], [hidden]).verdict).toBe('FAIL');
  // A refusal carrying internal metadata or a hidden value is no clean refusal.
  expect(judgeRefused([answer(403, { code: 'PROFILE_ACCESS_DENIED', partial: true })], [hidden]).verdict).toBe('FAIL');
  expect(judgeRefused([answer(403, { code: 'PROFILE_ACCESS_DENIED', detail: hidden })], [hidden]).verdict).toBe('FAIL');
});

it('refuses another company exactly like an unknown one, apart from the correlation', () => {
  const other = [refused('PROFILE_ACCESS_DENIED', 'one'), refused('PROFILE_ACCESS_DENIED', 'two')];
  const unknown = [refused('PROFILE_ACCESS_DENIED', 'three'), refused('PROFILE_ACCESS_DENIED', 'four')];
  expect(judgeLikeUnknown(other, unknown, [hidden]).verdict).toBe('PASS');
  const distinguishable = [refused('PROFILE_ACCESS_DENIED', 'three'), refused('ACTION_PERMISSION_DENIED', 'four')];
  expect(judgeLikeUnknown(other, distinguishable, [hidden]).verdict).toBe('FAIL');
  const detailed = [
    answer(403, { code: 'PROFILE_ACCESS_DENIED', correlationId: 'one', detail: 'company exists' }),
    refused('PROFILE_ACCESS_DENIED', 'two'),
  ];
  expect(judgeLikeUnknown(detailed, unknown, [hidden]).verdict).toBe('FAIL');
});

it('asks a company question with the company and its Market, a Guest question without, suggestions by prefix', () => {
  const company = { counterpartyId: 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b', marketId: 'market' };
  expect(businessQuestion('listing', hiddenWord, 'cs-CZ', company)).toEqual({
    b2b: company,
    facets: true,
    limit: 24,
    locale: 'cs-CZ',
    query: hiddenWord,
  });
  expect(businessQuestion('full', hiddenWord, 'cs-CZ')).toEqual({ limit: 24, locale: 'cs-CZ', query: hiddenWord });
  expect(businessQuestion('suggestions', hiddenWord, 'cs-CZ')).toEqual({
    locale: 'cs-CZ',
    query: hiddenWord.slice(0, -1),
  });
});

it.effect('reports MISSING with what DEV lacks when no business buyers are provisioned, sending nothing', () =>
  Effect.gen(function* missing() {
    yield* runBusinessProof({
      actor: Option.none(),
      config,
      customers: Option.none(),
      projectionKey: Option.none(),
      timeout: Duration.seconds(1),
      token: 'zkghij',
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((_request, url) => Effect.die(`Unexpected request to ${url.href}`)),
      ),
      Effect.provide(NodeFileSystem.layer),
      Effect.provide(SecureRandom.layerWebCrypto),
    );
    const recorder = yield* ProofRecorder;
    expect(yield* recorder.checks).toMatchObject([
      { step: 'business: the enrolment notice makes Search serve company A without a request', verdict: 'BLOCKED' },
      {
        step: 'business: after the revocation buyer A is refused on every route and its stored cursor',
        verdict: 'BLOCKED',
      },
      { step: 'preview: revoked buyer A refused without Guest fallback', verdict: 'BLOCKED' },
      {
        expected: '--customers b2b.client and b2b.buyerA',
        step: 'preview: buyer A draft shows only A’s private Product',
        verdict: 'BLOCKED',
      },
      { step: 'business: company search', verdict: 'MISSING' },
      { step: 'business: company search checks', verdict: 'BLOCKED' },
    ]);
    expect(yield* recorder.needsOnDev).toEqual([BUSINESS_CUSTOMERS_NEED]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it('credits the enrolment notice only with an answer received 30 s before the periodic reconciliation fell due', () => {
  const grant = 1_800_000_000_000;
  const notice = {
    dueAtMs: Option.some(grant + 600_000),
    keyed: true,
    servedAtMs: Option.some(grant + 20_000),
    startedAtMs: grant,
  };
  expect(judgeNotice(notice)).toMatchObject({ fields: { dueInMs: 600_000, servedInMs: 20_000 }, verdict: 'PASS' });
  // The bound is Search's due time, not --company-timeout-seconds: a late answer still before it counts.
  expect(judgeNotice({ ...notice, servedAtMs: Option.some(grant + 569_999) }).verdict).toBe('PASS');
  // No answer although the due time lay five minutes or more after the grant: the notice failed.
  expect(judgeNotice({ ...notice, servedAtMs: Option.none() }).verdict).toBe('FAIL');
  const atLead = { ...notice, dueAtMs: Option.some(grant + 300_000) };
  expect(judgeNotice({ ...atLead, servedAtMs: Option.none() }).verdict).toBe('FAIL');
  // An answer in the last 30 s before the due time may be the periodic pass's own: never credited.
  expect(judgeNotice({ ...notice, servedAtMs: Option.some(grant + 570_000) }).verdict).toBe('FAIL');
  // A due time under five minutes after the grant credits an early answer but cannot fail a missing one.
  const early = { ...notice, dueAtMs: Option.some(grant + 299_999) };
  expect(judgeNotice({ ...early, servedAtMs: Option.some(grant + 30_000) }).verdict).toBe('PASS');
  expect(judgeNotice({ ...early, servedAtMs: Option.some(grant + 269_999) }).verdict).toBe('BLOCKED');
  expect(judgeNotice({ ...early, servedAtMs: Option.none() })).toMatchObject({
    expected: NOTICE_DUE_NEED,
    verdict: 'BLOCKED',
  });
  // No due time read, or one already due at the grant: nothing tells the notice apart.
  expect(judgeNotice({ ...notice, dueAtMs: Option.none() })).toMatchObject({
    expected: NOTICE_DUE_NEED,
    verdict: 'BLOCKED',
  });
  expect(judgeNotice({ ...notice, dueAtMs: Option.some(grant) }).verdict).toBe('BLOCKED');
  // Without the projection key no due time is read, and the reason names the key.
  expect(judgeNotice({ ...notice, dueAtMs: Option.none(), keyed: false })).toMatchObject({
    expected: NOTICE_KEY_NEED,
    verdict: 'BLOCKED',
  });
  expect(NOTICE_KEY_NEED).toContain('--projection-key');
});

/** A's listing: Search has no index for A until `fromMs` after the grant, then A's own index answers it, empty. */
const answeredFrom = (startedAtMs: number, fromMs: number) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) => (now - startedAtMs >= fromMs ? listing([]) : refused('SEARCH_UNAVAILABLE', 'x', 503))),
  );
/** One wait for A from the grant; a due time `dueInMs` after it, none without the projection key. */
const awaitAnswer = (fromMs: number, dueInMs: Option.Option<number>) =>
  Effect.gen(function* wait() {
    const startedAtMs = yield* Clock.currentTimeMillis;
    yield* awaitNotice(answeredFrom(startedAtMs, fromMs), [], {
      dueAtMs: Option.map((inMs: number) => startedAtMs + inMs)(dueInMs),
      keyed: Option.isSome(dueInMs),
      startedAtMs,
    });
  });

it.effect('polls A once a second with no request until 30 s before the periodic reconciliation falls due', () =>
  Effect.gen(function* notice() {
    const due = Option.some(600_000);
    const fiber = yield* Effect.all(
      [
        awaitAnswer(20_000, due),
        // Later than any short --company-timeout-seconds, still well before the due time: the notice served A.
        awaitAnswer(400_000, due),
        // Never answered, or only in the last 30 s before the due time: the notice did not serve A.
        awaitAnswer(Number.POSITIVE_INFINITY, due),
        awaitAnswer(580_000, due),
        // Due a minute after the grant: too soon to fail the notice.
        awaitAnswer(Number.POSITIVE_INFINITY, Option.some(60_000)),
        // Without the projection key A is not asked at all.
        awaitAnswer(0, Option.none()),
      ],
      { discard: true },
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust(Duration.hours(1));
    yield* Fiber.join(fiber);
    const recorder = yield* ProofRecorder;
    expect(yield* recorder.checks).toMatchObject([
      { fields: { attempts: 21, servedInMs: 20_000 }, verdict: 'PASS' },
      { fields: { attempts: 401, servedInMs: 400_000 }, verdict: 'PASS' },
      { fields: { attempts: 570, servedInMs: null }, verdict: 'FAIL' },
      { fields: { attempts: 570, servedInMs: null }, verdict: 'FAIL' },
      { expected: NOTICE_DUE_NEED, fields: { attempts: 30, servedInMs: null }, verdict: 'BLOCKED' },
      { expected: NOTICE_KEY_NEED, fields: { attempts: 0, dueInMs: null }, verdict: 'BLOCKED' },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

const REQUEST_ID = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const operatorOf = (request: ProjectionOperator['request']): ProjectionOperator => ({
  request,
  status: Effect.die('the reconcile reads no status'),
});

it.effect('asks the reconcile with the projection key only: BLOCKED without it, FAIL when Search refuses it', () =>
  Effect.gen(function* reconcile() {
    const step = 'business: Search reconciles the B2B slice';
    const kinds: string[] = [];
    const refusing = operatorOf((_kind, requestStep) =>
      Effect.fail(
        ownerRefused('storefront', requestStep, 'commerce-search', 'search_projection_work_workload_required'),
      ),
    );
    const accepting = operatorOf((kind) =>
      Effect.sync(() => {
        kinds.push(kind);
        return REQUEST_ID;
      }),
    );
    yield* Effect.all(
      [
        requestCompanyReconcile(Option.none()),
        requestCompanyReconcile(Option.some(refusing)),
        requestCompanyReconcile(Option.some(accepting)),
      ],
      { discard: true },
    ).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((_request, url) => Effect.die(`Unexpected request to ${url.href}`)),
      ),
      Effect.provide(NodeFileSystem.layer),
      Effect.provide(SecureRandom.layerWebCrypto),
    );
    const recorder = yield* ProofRecorder;
    expect(kinds).toEqual(['RECONCILE']);
    expect(yield* recorder.checks).toMatchObject([
      { step, verdict: 'BLOCKED' },
      { fields: { outcome: 'OwnerRefused' }, step, verdict: 'FAIL' },
      { fields: { requestId: REQUEST_ID }, step, verdict: 'PASS' },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

const publicAnswer = (id: string) =>
  answer(200, {
    categories: { items: [{ categoryId: id, link: unavailableLink, name: 'Nářadí' }], state: 'ready' },
    content: {
      items: [{ contentId: id, language: 'cs', link: unavailableLink, name: 'Návod', useKey: 'navod' }],
      state: 'ready',
    },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: { items: [], total: 0 },
    state: 'results',
  });
it('B2C Guest isolation compares every route to a clean control, including links, headers and counts', () => {
  for (const [route, control] of [
    ['listing', listing([])],
    ['full', publicAnswer(shared)],
    ['suggestions', suggestions([])],
  ] as const) {
    expect(judgePrivateAnswer(route, control, control, [hidden], true).verdict).toBe('PASS');
    expect(
      judgePrivateAnswer(route, { ...control, headers: [['link', `/p/${hidden}`]] }, control, [hidden], true).verdict,
    ).toBe('FAIL');
    expect(judgePrivateAnswer(route, refused('PROFILE_ACCESS_DENIED', 'a'), control, [hidden], true).verdict).toBe(
      'FAIL',
    );
  }
  for (const wrong of [listing([shared]), listing([], categoryFacet(0)), listing([], { total: 1 })]) {
    expect(judgePrivateAnswer('listing', wrong, listing([]), [hidden], false).verdict).toBe('FAIL');
  }
  expect(judgePrivateAnswer('suggestions', suggestions([shared]), suggestions([]), [hidden], false).verdict).toBe(
    'FAIL',
  );
});
it('a private answer equals its control except for the per-request date, correlation and trace', () => {
  const control = {
    ...listing([]),
    headers: [
      ['date', 'Sun, 20 Dec 2026 10:00:00 GMT'],
      ['x-request-id', 'a'],
    ],
  } as const;
  const noise = {
    ...listing([]),
    headers: [
      ['Date', 'Sun, 20 Dec 2026 10:00:01 GMT'],
      ['X-Request-Id', 'b'],
    ],
  } as const;
  expect(judgePrivateAnswer('listing', noise, control, [hidden], false).verdict).toBe('PASS');
  const told = { ...noise, headers: [...noise.headers, ['x-total-count', '1']] } as const;
  expect(judgePrivateAnswer('listing', told, control, [hidden], false).verdict).toBe('FAIL');
});
it('a Guest refused the Channel passes only when the nonexistent word is refused the same way', () => {
  const channel = refused('STOREFRONT_CHANNEL_FORBIDDEN', 'a');
  expect(
    judgePrivateAnswer('full', channel, refused('STOREFRONT_CHANNEL_FORBIDDEN', 'b'), [hidden], true).verdict,
  ).toBe('PASS');
  expect(judgePrivateAnswer('full', channel, publicAnswer(shared), [hidden], true).verdict).toBe('FAIL');
  expect(
    judgePrivateAnswer('full', channel, refused('STOREFRONT_CHANNEL_FORBIDDEN', 'b'), [hidden], false).verdict,
  ).toBe('FAIL');
});
it('strict body requires HTTP 400 without products', () => {
  expect(judgeStrictBody(answer(400, {}), [hidden]).verdict).toBe('PASS');
  expect(judgeStrictBody(answer(400, { products: [] }), [hidden]).verdict).toBe('FAIL');
  expect(judgeStrictBody(listing([]), [hidden]).verdict).toBe('FAIL');
});
it('B cannot reuse A’s cursor or learn its private Product from a refusal', () => {
  for (const response of [refused('SEARCH_RESTART_REQUIRED', 'b', 409), refused('PROFILE_ACCESS_DENIED', 'c')]) {
    expect(judgeCompanyCursor(response, [hidden]).verdict).toBe('PASS');
    expect(judgeCompanyCursor({ ...response, headers: [['link', hidden]] }, [hidden]).verdict).toBe('FAIL');
  }
  expect(judgeCompanyCursor(listing([shared]), [hidden]).verdict).toBe('FAIL');
  expect(judgeCompanyCursor(refused('PROFILE_ACCESS_DENIED', 'x', 409), [hidden]).verdict).toBe('FAIL');
});
for (const group of ['categories', 'content'] as const) {
  it(`public ${group} across buyers requires matching IDs, not matching counts`, () => {
    const good = publicAnswer(shared);
    expect(judgeGroups(group, [good, good, good]).verdict).toBe('PASS');
    expect(judgeGroups(group, [good, publicAnswer(hidden), good]).verdict).toBe('FAIL');
    expect(judgeGroups(group, [good, good, refused('PROFILE_ACCESS_DENIED', 'x')]).verdict).toBe('FAIL');
    const empty = answer(200, {
      categories: { items: [], state: 'ready' },
      content: { items: [], state: 'ready' },
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items: [] },
      state: 'results',
    });
    expect(judgeGroups(group, [empty, empty, empty]).verdict).toBe('BLOCKED');
  });
}

it.effect('requires working buyer access and original session validity through each signed-out replay', () =>
  Effect.gen(function* buyerReplay() {
    const problem = yield* makeStorefrontProblem({ code: 'CUSTOMER_SESSION_INVALID' }, tenantId);
    const invalid = { body: JSON.stringify(problem), elapsedMs: 1, status: 401 };
    const expiry = Option.some(Redacted.make((yield* Clock.currentTimeMillis) + 1000));
    const replay = judgeBuyerReplay(invalid, expiry, 'PASS', [hidden]);
    expect((yield* replay).verdict).toBe('PASS');
    expect((yield* judgeBuyerReplay(invalid, expiry, 'FAIL', [hidden])).verdict).toBe('FAIL');
    expect((yield* judgeBuyerReplay(invalid, Option.none(), 'PASS', [hidden])).verdict).toBe('FAIL');
    expect((yield* judgeBuyerReplay(invalid, expiry, 'PASS', [tenantId])).verdict).toBe('FAIL');
    yield* TestClock.adjust(Duration.seconds(1));
    expect((yield* replay).verdict).toBe('FAIL');
  }),
);

const provisionedClient = Schema.decodeUnknownSync(StorefrontClientFileSchema)({
  clientId: shared,
  marketId: hidden,
  secret: 'unused',
  sellingLegalEntityId: tenantId,
  storefrontAppId: 'shop',
  storefrontApplicationId: shared,
});
const buyerLogin = { email: 'a@example.invalid', password: Redacted.make('unused') };
it.effect('names missing buyer B, companies and existing publication key before signing in', () =>
  Effect.gen(function* missingPair() {
    const portal = {
      authBaseUrl: new URL('https://shell.invalid/commerce-customer-context-api/api/portal-auth'),
      trustedOrigin: new URL('https://shop.invalid/'),
    };
    expect(
      Option.isNone(
        yield* previewBuyers(
          Option.some({
            b2b: { buyerA: buyerLogin, client: provisionedClient, languageTag: 'cs' },
            portal,
            schemaVersion: 1,
          }),
        ),
      ),
    ).toBe(true);
    expect(yield* (yield* ProofRecorder).checks).toMatchObject([
      {
        expected: '--customers b2b.assortmentKey and b2b.buyerB and b2b.companyA and b2b.companyB',
        verdict: 'BLOCKED',
      },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it('requires explicit B2B context for the exact seller and market', () => {
  const market = { marketId: hidden, selectionSource: 'EXPLICIT', sellingLegalEntityId: tenantId };
  const context = { channel: 'B2B', choices: [], market, status: 'RESOLVED' };
  expect(matchesMarket(answer(200, context), provisionedClient)).toBe(true);
  for (const change of [{ marketId: shared }, { sellingLegalEntityId: shared }, { selectionSource: 'SOLE_ELIGIBLE' }]) {
    expect(matchesMarket(answer(200, { ...context, market: { ...market, ...change } }), provisionedClient)).toBe(false);
  }
  expect(matchesBinding('opaque', provisionedClient, tenantId)).toBe(false);
});

const profileRead = 'counterparty.profile.read';
it('rejects shared identities, overlapping memberships and unauthorized or inactive profiles', () => {
  const membershipA = {
    counterpartyId: shared,
    permissions: [profileRead],
    profileId: tenantId,
    state: 'ACTIVE',
  };
  const membershipB = { ...membershipA, counterpartyId: hidden, profileId: shared };
  const a = {
    answer: answer(200, { counterparties: [membershipA] }),
    company: shared,
    email: buyerLogin.email,
    session: Redacted.make('one'),
    subject: Redacted.make('first'),
  };
  const b = {
    answer: answer(200, { counterparties: [membershipB] }),
    company: hidden,
    email: 'b@example.invalid',
    session: Redacted.make('two'),
    subject: Redacted.make('second'),
  };
  expect(isolatedPair(a, b)).toBe(true);
  expect(isolatedPair(a, { ...b, subject: Redacted.make('first') })).toBe(false);
  expect(isolatedPair(a, { ...b, email: a.email.toUpperCase() })).toBe(false);
  expect(isolatedPair(a, { ...b, session: Redacted.make('one') })).toBe(false);
  for (const counterparties of [
    [],
    [membershipA],
    [membershipB, membershipA],
    [{ ...membershipB, permissions: [] }],
    [{ ...membershipB, permissions: [...membershipB.permissions, 'counterparty.access.manage'] }],
    [{ ...membershipB, state: 'SUSPENDED' }],
    [{ ...membershipB, profileId: tenantId }],
  ]) {
    expect(isolatedPair(a, { ...b, answer: answer(200, { counterparties }) })).toBe(false);
  }
  expect(judgeLikeUnknown([], [], []).verdict).toBe('FAIL');
});

const clientClaims = {
  aud: 'commerce-storefront-api',
  compositionRevision: 'a'.repeat(64),
  exp: 301,
  iat: 1,
  iss: 'fixture',
  jti: hidden,
  principal: {
    authBindingId: shared,
    authContextRef: 'fixture',
    authenticationNamespaceId: 'staff',
    authMethod: 'api_key',
    legalEntityId: tenantId,
    principalId: shared,
    tenantId,
    trustedStorefrontId: 'shop',
    trustedStorefrontResourceId: shared,
  },
  sub: shared,
  targetBuildMarker: 'fixture',
  tokenUse: 'storefront_client_access',
  ver: 2,
};
const fixtureBearer = `fixture.${Buffer.from(JSON.stringify(clientClaims)).toString('base64url')}.fixture`;
it('compares the edge token to the exact client registration and Demo tenant', () => {
  expect(matchesBinding(fixtureBearer, provisionedClient, tenantId)).toBe(true);
  expect(matchesBinding(fixtureBearer, provisionedClient, shared)).toBe(false);
  for (const field of ['clientId', 'sellingLegalEntityId', 'storefrontAppId', 'storefrontApplicationId']) {
    expect(matchesBinding(fixtureBearer, { ...provisionedClient, [field]: hidden }, tenantId)).toBe(false);
  }
});
const proofPair = Schema.decodeUnknownSync(BusinessPairSchema)({
  assortmentKey: 'fixture-key',
  buyerA: { email: buyerLogin.email, password: 'unused' },
  buyerB: { email: 'b@example.invalid', password: 'unused' },
  client: Schema.encodeSync(StorefrontClientFileSchema)(provisionedClient),
  companyA: shared,
  companyB: hidden,
  languageTag: 'cs',
});
const meReply = (counterpartyId: string, profileId: string) => ({
  counterparties: [{ counterpartyId, permissions: [profileRead], profileId, state: 'ACTIVE' }],
});
const sameSubject = 'same subject';
const unverifiedGrant = 'unverified grant';
const exchangePath = '/shell-super-app-api/auth/api-key/gateway-context';
const explainPath = 'POST /shell-super-app-api/shell/access/explain';
const issuedAnswer = (scenario: string) => {
  const principalId = scenario === 'foreign owner' ? shared : hidden;
  const claims = {
    aud: 'assortment',
    compositionRevision: clientClaims.compositionRevision,
    exp: 300,
    iat: 0,
    iss: clientClaims.iss,
    jti: clientClaims.jti,
    principal: {
      authBindingId: shared,
      authContextRef: 'better-auth-api-key:fixture',
      authenticationNamespaceId: 'ontos.staff.better-auth.v1',
      authMethod: 'api_key',
      legalEntityId: scenario === 'company key' ? tenantId : undefined,
      principalId,
      tenantId: scenario === 'foreign tenant' ? shared : tenantId,
    },
    sub: principalId,
    targetBuildMarker: clientClaims.targetBuildMarker,
    ver: 2,
  };
  return Response.json({
    apiBaseUrl: '/shell-super-app-api/module-api/assortment/fixture/assortment-api',
    compositionRevision: claims.compositionRevision,
    expiresAt: claims.exp,
    token: `fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`,
  });
};
for (const scenario of [
  'guest',
  sameSubject,
  'manager',
  'foreign owner',
  'foreign tenant',
  'company key',
  unverifiedGrant,
]) {
  it.effect(`B2B ${scenario} stops all writes and signs both buyers out`, () =>
    Effect.gen(function* preflight() {
      const paths: string[] = [];
      const pairRejected = scenario === sameSubject || scenario === 'manager';
      const exchanges: string[] = [];
      const send: typeof fetch = (input) => {
        exchanges.push(new URL(new Request(input).url).pathname);
        return Promise.resolve(issuedAnswer(scenario));
      };
      const replies: Response[] = [
        Response.json({ access_token: fixtureBearer, expires_in: 300, token_type: 'Bearer' }),
        ...['one', 'two'].flatMap((value) => [
          edgeCreated(`__Secure-commerce-portal.session_token=${value}`),
          edgeAccount(scenario === sameSubject ? 'same' : value, tenantId),
        ]),
        edgePrivateReceipt(scenario === sameSubject ? 'same' : 'two'),
        Response.json({
          channel: 'B2B',
          choices: [],
          market: { marketId: hidden, selectionSource: 'EXPLICIT', sellingLegalEntityId: tenantId },
          status: 'RESOLVED',
        }),
        Response.json(meReply(shared, tenantId)),
        Response.json(
          scenario === 'manager'
            ? {
                counterparties: [
                  {
                    ...meReply(hidden, shared).counterparties[0],
                    permissions: [profileRead, 'counterparty.access.manage'],
                  },
                ],
              }
            : meReply(hidden, shared),
        ),
        ...Array.from({ length: pairRejected ? 0 : 12 }, (_, i) =>
          scenario === 'guest' && i === 10
            ? Response.json({ items: [] })
            : Response.json({ code: 'PROFILE_ACCESS_DENIED' }, { status: 403 }),
        ),
        ...(scenario === unverifiedGrant ? [new Response(null, { status: 422 })] : []),
        edgeRevoked(),
        edgeRevoked(),
      ];
      const http = HttpClient.make((request, url) => {
        paths.push(`${request.method} ${url.pathname}`);
        const response = replies.shift();
        return response === undefined
          ? Effect.die('unexpected write')
          : Effect.succeed(HttpClientResponse.fromWeb(request, response));
      });
      const client = yield* openShellClient(config.shellOrigin).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      yield* runBusinessProof({
        actor: Option.some({
          client,
          compositionRevision: clientClaims.compositionRevision,
          email: buyerLogin.email,
          principalId: hidden,
          shellOrigin: config.shellOrigin,
          tenantId,
        }),
        config: {
          ...config,
          accounts: { ...config.accounts, owner: { ...config.accounts.owner, principalId: hidden } },
          demoTenant: { legalEntityId: tenantId, tenantId },
        },
        customers: Option.some({
          b2b: proofPair,
          portal: {
            authBaseUrl: new URL('https://shell.invalid/commerce-customer-context-api/api/portal-auth'),
            trustedOrigin: new URL('https://shop.invalid/'),
          },
          schemaVersion: 1,
        }),
        projectionKey: Option.none(),
        timeout: Duration.seconds(1),
        token: 'zkghij',
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, send),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(NodeFileSystem.layer),
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      expect(paths.slice(6, 9)).toEqual([
        'GET /storefront/v1/context',
        'GET /storefront/v1/me',
        'GET /storefront/v1/me',
      ]);
      expect(paths.slice(-2)).toEqual([`DELETE ${edgeLogoutPath}`, `DELETE ${edgeLogoutPath}`]);
      expect(replies).toHaveLength(0);
      expect(exchanges).toEqual(pairRejected || scenario === 'guest' ? [] : [exchangePath]);
      const probes = paths.slice(9, scenario === unverifiedGrant ? -3 : -2);
      expect(probes).toHaveLength(pairRejected ? 0 : 12);
      for (const path of probes) {
        expect(path).toMatch(/^POST \/storefront\/v1\/(?:searches|product-searches|search-suggestions)$/u);
      }
      if (scenario === unverifiedGrant) {
        expect(paths.at(-3)).toBe(explainPath);
      }
      const checks = yield* (yield* ProofRecorder).checks;
      expect(
        checks
          .filter(({ step }) => step.includes('after the revocation') || step.includes('revoked buyer A'))
          .map(({ verdict }) => verdict),
      ).toEqual(['BLOCKED', 'BLOCKED']);
      expect(paths.some((path) => path.includes('/access-grants'))).toBe(false);
      if (scenario === 'guest') {
        expect(checks).toContainEqual(
          expect.objectContaining({
            step: 'business: buyer B refused the opposite company before publication',
            verdict: 'FAIL',
          }),
        );
      } else {
        expect(checks).toContainEqual(
          expect.objectContaining({ step: 'business: company search checks', verdict: 'BLOCKED' }),
        );
      }
    }).pipe(Effect.provide(ProofRecorderLive)),
  );
}
