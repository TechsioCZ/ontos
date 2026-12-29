import { DateTime, Duration, Effect, Fiber, Option, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { GATEWAY_ASSERTION_TTL_SECONDS } from '../../packages/shared-contracts/src/gateway-context.ts';
import { StorefrontClientTokenResponseSchema } from '../../packages/shared-contracts/src/storefront-client-token.ts';
import { StorefrontClientFileSchema } from './config.mts';
import type { ProofAccount, ProofAccountKey } from './config.mts';
import type { JsonBody, JsonValue } from './http.mts';
import { judgeReadAudit } from './read-audit.mts';
import { captureReadReceipt } from './read-receipt.mts';
import { ProofRunIdSchema, ProofRecorder, proofRecorder } from './report.mts';
import { awaitServing, matchesProduct, pollFilteredListing, pollRoute } from './storefront.mts';
import type { PinnedConfig, StorefrontProofResult } from './storefront.mts';

/*
 * Fixtures of the storefront proof's unit tests: an inert DEV configuration on `.invalid` origins, the Storefront Client,
 * the run Product, and a scripted HTTP client that answers each request with the next reply and records it.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const otherTenant = { legalEntityId: 'other', tenantId: '2324e814-2274-41bc-92bf-10803cb30c8a' };
const account = (key: ProofAccountKey): ProofAccount => ({
  email: `${key}@example.invalid`,
  expectedState: 'authenticated',
  password: Redacted.make('unused'),
  principalId: key,
  tenantId: key === 'otherTenant' ? otherTenant.tenantId : tenantId,
});

const storefrontClient = Schema.decodeUnknownSync(StorefrontClientFileSchema)({
  clientId: '4ace6e93-22c5-48ef-bae2-d57096f883df',
  marketId: '6062b373-37a2-4c50-a1fa-db60087590e6',
  secret: 'unused',
  sellingLegalEntityId: '8ecba3b9-7ea2-4840-a58c-05a36dfac693',
  storefrontAppId: 'shop',
  storefrontApplicationId: '14d14c1b-cd49-43c0-9c4a-c7f2558bd688',
});

const config: PinnedConfig = {
  accounts: {
    finance: account('finance'),
    norole: account('norole'),
    otherTenant: account('otherTenant'),
    owner: account('owner'),
    sales: account('sales'),
    warehouse: account('warehouse'),
  },
  demoTenant: { legalEntityId: storefrontClient.sellingLegalEntityId, tenantId },
  isolationClients: [],
  otherTenant,
  pin: { buildMarker: 'offline', compositionRevision: 'a'.repeat(64) },
  shellOrigin: 'https://shell.invalid',
  storefrontApi: 'https://storefront.invalid',
  storefrontClient: Option.some(storefrontClient),
};

const productId = 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9';
const productName = 'orchid Bílá orchidej';
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const product = { link: unavailableLink, matches: [], name: productName, productId };
const served: StorefrontProofResult = { client: storefrontClient, productId, productName, query: 'orchid' };

/** One scripted answer: JSON, an HTML page, or no answer at all (a transport failure). */
type Reply =
  | { readonly json: JsonValue; readonly status: number }
  | { readonly html: string; readonly status: number }
  | { readonly lost: true };
const LOST: Reply = { lost: true };

const ok = (json: JsonValue): Reply => ({ json, status: 200 });
const token = (label: string): Reply =>
  ok(
    Schema.decodeUnknownSync(StorefrontClientTokenResponseSchema)({
      access_token: label,
      expires_in: GATEWAY_ASSERTION_TTL_SECONDS,
      token_type: 'Bearer',
    }),
  );

const accessToken = (app: string) => {
  const claims = {
    aud: 'commerce-storefront-api',
    compositionRevision: config.pin.compositionRevision,
    exp: GATEWAY_ASSERTION_TTL_SECONDS,
    iat: 0,
    iss: 'offline',
    jti: storefrontClient.clientId,
    principal: {
      ...config.demoTenant,
      authBindingId: storefrontClient.clientId,
      authContextRef: 'offline',
      authenticationNamespaceId: 'offline',
      authMethod: 'api_key',
      principalId: storefrontClient.clientId,
      trustedStorefrontId: app,
      trustedStorefrontResourceId: storefrontClient.storefrontApplicationId,
    },
    sub: storefrontClient.clientId,
    targetBuildMarker: config.pin.buildMarker,
    tokenUse: 'storefront_client_access',
    ver: 2,
  };
  return `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.offline`;
};
const pollBearer = accessToken(storefrontClient.storefrontAppId);
const basic = btoa(`${storefrontClient.clientId}:unused`);
const issue = {
  authorization: `Basic ${basic}`,
  body: { grant_type: 'client_credentials', legal_entity_id: storefrontClient.sellingLegalEntityId },
  method: 'POST',
  url: `${config.shellOrigin}/shell-super-app-api/auth/oauth2/token`,
};

interface RecordedCall {
  readonly authorization: string | undefined;
  readonly body: JsonValue;
  readonly method: string;
  readonly url: string;
}

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** Answers each request with the next reply, `latency` late on the storefront edge; fails the test when none is left. */
const scriptedHttp = (replies: Reply[], latency = Duration.zero) => {
  const calls: RecordedCall[] = [];
  const http = HttpClient.make((request, url) => {
    const text = Predicate.isTagged(request.body, 'Uint8Array') ? new TextDecoder().decode(request.body.body) : '';
    const form = url.origin === config.shellOrigin ? Object.fromEntries(new URLSearchParams(text)) : undefined;
    const json = form !== undefined || text.length === 0 ? null : decodeJson(text);
    calls.push({
      authorization: request.headers['authorization'],
      body: form ?? json,
      method: request.method,
      url: url.href,
    });
    const reply = replies.shift();
    if (reply === undefined) {
      return Effect.die(`Unexpected request to ${url.href}`);
    }
    if ('lost' in reply) {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ cause: new Error('connection reset'), request }),
        }),
      );
    }
    const response = HttpClientResponse.fromWeb(
      request,
      'html' in reply
        ? new Response(reply.html, { headers: { 'content-type': 'text/html' }, status: reply.status })
        : Response.json(reply.json, { status: reply.status }),
    );
    return url.origin === config.storefrontApi && Duration.isPositive(latency)
      ? Effect.sleep(latency).pipe(Effect.as(response))
      : Effect.succeed(response);
  });
  return { calls, http };
};

/** The storefront Search request the proof sends with a bearer token. */
const edgeCall = (route: string, label: string, body: JsonBody) => ({
  authorization: `Bearer ${label}`,
  body,
  method: 'POST',
  url: `${config.storefrontApi}/storefront/v1/${route}`,
});

const miss = { items: [], sort: 'RELEVANCE', state: 'results', total: 0 };
const found = { items: [product], sort: 'RELEVANCE', state: 'results', total: 1 };
const listingRoute = 'product-searches';
const read = edgeCall(listingRoute, pollBearer, { limit: 24, locale: 'cs', query: 'orchid' });
const step = 'after the category rename the listing serves "orchid" again';

const awaitCategoryRename = awaitServing(
  step,
  `${productId} among the items, every answer meanwhile HTTP 200`,
  served.query,
  pollRoute(
    config,
    served.client,
    'listing',
    served.query,
    (_ids, page) => matchesProduct(page, served),
    Duration.seconds(120),
  ),
);

it.effect('keeps polling after a lost answer, measures freshness and reports the lost answer as its own failure', () =>
  Effect.gen(function* survivesTransportFailure() {
    // The DEV run that stopped here: the first read after the Category rename got no HTTP answer at all.
    const { calls, http } = scriptedHttp([token(pollBearer), LOST, ok(miss), ok(miss), ok(found)]);
    const fiber = yield* awaitCategoryRename.pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(3));
    expect(yield* Fiber.join(fiber)).toBe(true);
    expect(calls).toEqual([issue, read, read, read, read]);
    expect(yield* (yield* ProofRecorder).checks).toMatchObject([
      {
        fields: { attempts: 4, elapsedMs: 3000, non200: 0, statuses: '200,none', transportFailures: 1 },
        httpStatus: 200,
        step,
        verdict: 'PASS',
      },
      {
        fields: { attempts: 4, transportFailures: 1 },
        step: `${step}: attempts without an HTTP answer`,
        verdict: 'FAIL',
      },
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('answers false when the bound passes before the Product is served, so no timed read starts', () =>
  Effect.gen(function* neverServed() {
    const replies = [token(pollBearer), LOST, ...Array.from({ length: 200 }, () => ok(miss))];
    const { http } = scriptedHttp(replies);
    const fiber = yield* awaitCategoryRename.pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(121));
    expect(yield* Fiber.join(fiber)).toBe(false);
    expect(yield* (yield* ProofRecorder).checks).toMatchObject([
      { fields: { problem: 'freshness timeout', transportFailures: 1 }, step, verdict: 'FAIL' },
      { step: `${step}: attempts without an HTTP answer`, verdict: 'FAIL' },
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails the poll check on a 503 meanwhile while still reporting that the Product was served again', () =>
  Effect.gen(function* unavailableMeanwhile() {
    const { http } = scriptedHttp([
      token(pollBearer),
      { json: { code: 'SEARCH_UNAVAILABLE' }, status: 503 },
      ok(found),
    ]);
    const fiber = yield* awaitCategoryRename.pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(1));
    expect(yield* Fiber.join(fiber)).toBe(true);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks).toMatchObject([{ fields: { non200: 1, transportFailures: 0 }, step, verdict: 'FAIL' }]);
    expect(checks).toHaveLength(1);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const categoryId = '435c5d01-e47d-47da-9c2c-c1393923a45b';
const filterRead = edgeCall(listingRoute, pollBearer, {
  facets: true,
  filters: { categoryIds: [categoryId] },
  limit: 24,
  locale: 'cs',
  query: served.query,
});
const filterPoll = pollFilteredListing(config, served, categoryId, Duration.seconds(4));
const filtered = {
  ...found,
  facets: {
    items: [
      { key: { kind: 'category' }, kind: 'values', values: [{ count: 1, value: { categoryId, kind: 'category' } }] },
    ],
    state: 'ready',
  },
};

it.effect('stops immediately on a malformed 200 or refusal and never counts a token as a listing', () =>
  Effect.gen(function* deniedFilter() {
    for (const reply of [
      { json: { state: 'invalid' }, status: 200 },
      { json: filtered, status: 403 },
    ]) {
      const { calls, http } = scriptedHttp([token(pollBearer), reply]);
      const result = yield* filterPoll.pipe(Effect.provideService(HttpClient.HttpClient, http));
      expect(result).toMatchObject({
        answer: { status: reply.status },
        attempts: 1,
        elapsedMs: 0,
        non200: reply.status === 200 ? 0 : 1,
        passes: false,
      });
      expect(calls).toEqual([issue, filterRead]);
    }
    const { calls, http } = scriptedHttp([{ json: {}, status: 503 }]);
    const result = yield* filterPoll.pipe(Effect.provideService(HttpClient.HttpClient, http));
    expect(result).toMatchObject({
      attempts: 0,
      fields: { credentialStatus: 503, statuses: '' },
      non200: 0,
      passes: false,
    });
    expect(result.answer).toBeUndefined();
    expect(calls).toEqual([issue]);
  }),
);

it.effect('respects the filter deadline during a retry delay and a slow successful response', () =>
  Effect.gen(function* deadline() {
    for (const delay of [3500, 4100]) {
      const { calls, http } = scriptedHttp(
        [token(pollBearer), ok(delay < 4000 ? found : filtered)],
        Duration.millis(delay),
      );
      const fiber = yield* filterPoll.pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(5));
      expect(yield* Fiber.join(fiber)).toMatchObject({
        attempts: 1,
        elapsedMs: 4000,
        fields: { problem: 'freshness timeout', statuses: delay < 4000 ? '200' : '' },
        passes: false,
      });
      expect(calls).toEqual([issue, filterRead]);
    }
  }),
);

it.effect('binds the receipt to the exact bearer accepted for the Guest listing, not the configured app alone', () =>
  Effect.gen(function* receipts() {
    const client = storefrontClient;
    for (const [ownerTenant, app, status, expected] of [
      [tenantId, 'shop', 200, 'PASS'],
      [tenantId, 'other-shop', 200, 'BLOCKED'],
      [otherTenant.tenantId, 'shop', 200, 'BLOCKED'],
      [tenantId, 'shop', 503, 'BLOCKED'],
    ] as const) {
      const bearer = accessToken(app);
      const { calls, http } = scriptedHttp([token(bearer), { json: miss, status }]);
      const checks = yield* Effect.gen(function* receipt() {
        yield* captureReadReceipt(
          Effect.succeed({ scope: { storefrontAppId: 'shop', tenantId: ownerTenant } }),
          config,
          client,
          productId,
          'sentinel',
        );
        return yield* (yield* ProofRecorder).checks;
      }).pipe(
        Effect.provideServiceEffect(ProofRecorder, proofRecorder),
        Effect.provideService(HttpClient.HttpClient, http),
      );
      const expectedCalls = ownerTenant === tenantId ? [issue] : [];
      if (ownerTenant === tenantId && app === client.storefrontAppId) {
        expect(calls).toEqual([
          issue,
          edgeCall(listingRoute, bearer, { limit: 24, locale: 'cs', query: 'nulasentinel' }),
        ]);
      } else {
        expect(calls).toEqual(expectedCalls);
      }
      expect(checks.map((c) => c.verdict)).toEqual([expected]);
      expect(JSON.stringify(checks)).not.toContain('sentinel');
      const log = Option.some(
        `SEARCH_READ_AUDIT ${JSON.stringify({ from: '1970-01-01T00:00:00.000Z', ownerCapabilitiesAt: [0], questionInputHashes: 0, questionPayloads: 0, questionRows: 0, recordedStaffReads: 1, tenant: 'ontos-demo', until: '1970-01-01T00:00:01.000Z' })}`,
      );
      expect(
        judgeReadAudit(log, {
          checks,
          finishedAt: DateTime.makeUnsafe(1000),
          mode: 'run',
          runId: ProofRunIdSchema.make(productId),
          startedAt: DateTime.makeUnsafe(0),
        }).map((c) => c.verdict),
      ).toEqual(Array.from({ length: 4 }, () => expected));
      expect(JSON.stringify(checks)).not.toContain(bearer);
    }
  }),
);
