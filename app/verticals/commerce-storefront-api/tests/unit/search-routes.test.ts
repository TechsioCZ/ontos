import { StorefrontChannelBoundary } from '@app/commerce-storefront-api-contracts/channel-boundary';
import {
  StorefrontProductSearchRequestSchema,
  StorefrontProductSearchResponseSchema,
  StorefrontSearchRequestSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsRequestSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '@app/commerce-storefront-api-contracts/search';
import { ModuleStateGateLive, TenantModuleStateService, defineTenantModuleEntrypoint } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, STOREFRONT_ACCESS_TOKEN_USE } from '@app/shared-contracts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { Clock, ConfigProvider, Context, Effect, Layer, Logger, Schema, Struct, Tracer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpRouter, HttpServer } from 'effect/http';
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { ChannelClientSlotsLive } from '../../api/ingress/channel-concurrency.ts';
import { publicRead, storefrontChannelBoundaryLive } from '../../api/ingress/channel-gateway.ts';
import { channelRouteOwnerAttempts, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { answerSearchFull, answerSearchList, answerSearchSuggestions } from '../../api/ingress/search-discovery.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

/*
 * The three Commerce Search routes behind the whole edge boundary over HTTP: a signed storefront token, the required
 * route limits, Storefront Registry and Commerce Search behind one recording transport. The probe group has the
 * published route keys, the edge's public schemas with the edge API's strict decoding and the published handlers.
 */

const issuer = 'https://shell.example.test';
const shellBaseUrl = `${issuer}/shell-super-app-api`;
const frozenMillis = 1_700_000_000_000;
const maxBodyBytes = 1024;
const locale = 'cs-CZ';
const tenantId = '50000000-0000-4000-8000-000000000001';
const productId = '10000000-0000-4000-8000-000000000001';
const variantId = '10000000-0000-4000-8000-000000000002';
const brandId = '10000000-0000-4000-8000-000000000003';
/** A synthetic question that is also a well-formed correlation id, so only the route's policy can refuse it. */
const canary = 'canary-query-7f3a9c41';
const searchAudience = 'commerce-search';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const post = <const Name extends string, Payload extends Schema.Top, Success extends Schema.Top>(
  name: Name,
  payload: Payload,
  success: Success,
) => HttpApiEndpoint.post(name, `/search/${name}`, { payload, success });

/** Strict as the edge's own API: an undeclared member is refused, never dropped. */
const probeApi = HttpApi.make('SearchRoutesProbe')
  .add(
    HttpApiGroup.make('search')
      .add(post('list', StorefrontProductSearchRequestSchema, StorefrontProductSearchResponseSchema))
      .add(post('full', StorefrontSearchRequestSchema, StorefrontSearchResponseSchema))
      .add(post('suggestions', StorefrontSearchSuggestionsRequestSchema, StorefrontSearchSuggestionsResponseSchema))
      .middleware(StorefrontChannelBoundary),
  )
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' });

const searchRouteKeys = ['search.list', 'search.full', 'search.suggestions'] as const;
type SearchRouteKey = (typeof searchRouteKeys)[number];

/** The Commerce Search capability a route declares, the one a failed Search call is recorded under. */
const searchCapabilityOf = (routeKey: SearchRouteKey) => channelRoutes[routeKey].ownerCalls[1];

const routeLimits = JSON.stringify(
  Object.fromEntries(
    Struct.keys(channelRoutes).map((routeKey) => [
      routeKey,
      { deadlineMillis: 5000, maxBodyBytes, maxOwnerAttempts: Math.max(3, channelRouteOwnerAttempts(routeKey)) },
    ]),
  ),
);

const json = (status: number, body: Schema.JsonObject) =>
  Response.json(body, {
    headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
    status,
  });

interface Outbound {
  /** The audience a Shell delegation exchange asked for. */
  readonly audience?: string;
  readonly body: string;
  readonly headers: readonly (readonly [name: string, value: string])[];
  readonly kind: 'exchange' | 'registry' | 'search';
  readonly url: string;
}

/** What Storefront Registry and Commerce Search answer; a test changes them before it sends. */
interface OwnerAnswers {
  registry: 'CURRENT' | 'NOT_CURRENT';
  search: Schema.JsonObject;
  searchStatus: number;
}

const decodeExchange = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ audience: Schema.String })));

/** Shell, Storefront Registry and Commerce Search behind one transport that records every outbound call. */
const makeOwners = (compositionRevision: string, issuedMillis: number) => {
  const calls: Outbound[] = [];
  const answers: OwnerAnswers = { registry: 'CURRENT', search: { state: 'empty_query' }, searchStatus: 200 };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = await request.text();
    const sent = { body, headers: [...request.headers.entries()], url: request.url };
    if (new URL(request.url).pathname.endsWith('/auth/delegated/gateway-context')) {
      const { audience } = decodeExchange(body);
      calls.push({ ...sent, audience, kind: 'exchange' });
      return json(200, {
        apiBaseUrl: `/${audience}-api`,
        compositionRevision,
        expiresAt: Math.floor(issuedMillis / 1000) + 60,
        token: 'delegated',
      });
    }
    if (request.url.startsWith(`${issuer}/storefront-registry-api/`)) {
      calls.push({ ...sent, kind: 'registry' });
      const asked = Schema.decodeUnknownSync(CurrentStorefrontApplicationRequestSchema)(JSON.parse(body));
      return answers.registry === 'CURRENT'
        ? json(200, {
            ...asked,
            allowedChannels: ['B2C', 'B2B'],
            effectiveInterval: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
            lifecycle: 'ACTIVE',
            observedAt: asked.effectiveAt,
            outcome: 'CURRENT',
            ownerRevision: '1',
          })
        : json(200, {
            ...asked,
            lifecycle: 'SUSPENDED',
            outcome: 'NOT_CURRENT',
            ownerRevision: '1',
            reason: 'suspended',
          });
    }
    calls.push({ ...sent, kind: 'search' });
    return answers.searchStatus === 200
      ? json(200, answers.search)
      : json(answers.searchStatus, { retryable: true, status: answers.searchStatus, title: 'unavailable' });
  };
  return { answers, calls, transport: Layer.succeed(FetchHttpClient.Fetch, fetch) };
};

const entrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.search',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const principalId = '40000000-0000-4000-8000-000000000001';

const makeEdge = Effect.fnUntraced(function* makeEdge() {
  yield* TestClock.setTime(frozenMillis);
  const clock = yield* Clock.Clock;
  const issuedAt = Math.floor(frozenMillis / 1000);
  const composition = yield* makeApplicationCompositionSnapshotFixture(
    ['commerce-storefront-api'],
    ultramodernApiMarker.buildMarker,
  );
  const { privateKey, publicKey } = yield* Effect.promise(async () => await generateKeyPair('Ed25519'));
  const jwk = {
    ...(yield* Effect.promise(async () => await exportJWK(publicKey))),
    alg: 'EdDSA',
    kid: 'edge',
    use: 'sig',
  };
  const owners = makeOwners(composition.composition.revision, frozenMillis);

  const hostLive = Layer.mergeAll(
    ModuleStateGateLive.pipe(
      Layer.provide(
        Layer.succeed(TenantModuleStateService, {
          getTenantModuleStates: () => Effect.succeed([{ moduleKey: 'commerce.storefront-api', state: 'active' }]),
          listActiveTenantModules: () => Effect.die('not used'),
          listTenantModuleStates: () => Effect.die('not used'),
        }),
      ),
    ),
    Layer.succeed(
      ActiveApplicationCompositionService,
      makeActiveApplicationCompositionService(Effect.succeed(composition)),
    ),
    makeGatewayPrincipalVerifierLayer(
      ConfigProvider.fromUnknown({
        ONTOS_GATEWAY_ISSUER: issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [jwk] }),
      }),
    ),
    nodeCryptoLayer,
    ChannelClientSlotsLive,
  );

  const token = (tokenUse: string) =>
    Effect.promise(
      async () =>
        await new SignJWT({
          compositionRevision: composition.composition.revision,
          principal: {
            authBindingId: '30000000-0000-4000-8000-000000000001',
            authContextRef: 'storefront-key',
            authenticationNamespaceId: 'ontos.identity.better-auth.v1',
            authMethod: 'api_key',
            legalEntityId: '70000000-0000-4000-8000-000000000001',
            principalId,
            tenantId,
            trustedStorefrontId: 'shop-a',
          },
          targetBuildMarker: ultramodernApiMarker.buildMarker,
          tokenUse,
          ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
        })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'edge', typ: 'JWT' })
          .setIssuer(issuer)
          .setAudience('commerce-storefront-api')
          .setSubject(principalId)
          .setIssuedAt(issuedAt)
          .setExpirationTime(issuedAt + 300)
          .setJti('60000000-0000-4000-8000-000000000001')
          .sign(privateKey),
    );

  const groupLive = HttpApiBuilder.group(probeApi, 'search', (handlers) =>
    handlers
      .handle('list', publicRead({ channels: ['B2C'], routeKey: 'search.list' }, answerSearchList))
      .handle('full', publicRead({ channels: ['B2C'], routeKey: 'search.full' }, answerSearchFull))
      .handle(
        'suggestions',
        publicRead({ channels: ['B2C'], routeKey: 'search.suggestions' }, answerSearchSuggestions),
      ),
  ).pipe(Layer.provide(storefrontChannelBoundaryLive(entrypoint)));
  const web = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(probeApi).pipe(
          Layer.provide(groupLive.pipe(Layer.provide(hostLive))),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(nodeCryptoLayer),
        ),
        { disableLogger: true },
      ),
    ),
    (resource) => Effect.promise(async () => await resource.dispose()),
  );

  /** Every log entry and span the edge writes while it answers. */
  const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const spans: Tracer.NativeSpan[] = [];
  const requestContext = Context.merge(
    yield* Layer.build(owners.transport),
    Context.make(Clock.Clock, clock).pipe(
      Context.add(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          ONTOS_GATEWAY_MODULE_API_KEY: 'module-key',
          ONTOS_SHELL_GATEWAY_BASE_URL: shellBaseUrl,
          ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits,
        }),
      ),
      Context.add(
        Logger.CurrentLoggers,
        new Set([
          Logger.make((options) => {
            logs.push(Logger.formatStructured.log(options));
          }),
        ]),
      ),
      Context.add(
        Tracer.Tracer,
        Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        }),
      ),
    ),
  );

  interface Sent {
    readonly body?: Schema.JsonObject;
    readonly headers?: Readonly<Record<string, string>>;
    /** The bearer token; `null` sends none. */
    readonly token?: string | null;
  }

  const send = Effect.fnUntraced(function* send(routeKey: SearchRouteKey, sent: Sent = {}) {
    const bearer = sent.token === undefined ? yield* token(STOREFRONT_ACCESS_TOKEN_USE) : sent.token;
    const headers = new Headers({ 'content-type': 'application/json', 'ontos-channel': 'B2C', ...sent.headers });
    if (bearer !== null) {
      headers.set('authorization', `Bearer ${bearer}`);
    }
    const init = {
      body: sent.body === undefined ? null : JSON.stringify(sent.body),
      headers,
      method: 'POST',
    };
    const request = new Request(`https://edge.example.test/search/${routeKey.split('.')[1] ?? ''}`, init);
    return yield* Effect.promise(async () => {
      const received = await web.handler(request, requestContext);
      return {
        headers: [...received.headers.entries()],
        status: received.status,
        text: await received.text(),
      };
    });
  });

  return { logs, owners, send, spans, token };
});

const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${resourceType}`,
  tenantId,
});

/** A valid question of each route; `query` is the free text the storefront's customer typed. */
const questionOf = (routeKey: SearchRouteKey, query: string) =>
  routeKey === 'search.list'
    ? { facets: true, filters: { brandIds: [brandId] }, limit: 12, locale, query, sort: 'RELEVANCE' }
    : { locale, query };

/** The same question as Commerce Search is asked it, member by member. */
const ownerQuestionOf = (routeKey: SearchRouteKey, query: string) =>
  routeKey === 'search.list'
    ? {
        facets: 'include',
        filters: { brands: [catalogRef('brand', brandId)] },
        languageTag: locale,
        pageSize: 12,
        query,
        sort: 'RELEVANCE',
      }
    : { languageTag: locale, query };

const recordsOf = (logs: ReturnType<typeof Logger.formatStructured.log>[]) =>
  logs.filter((entry) => entry.message === 'Commerce storefront request').map(({ annotations }) => annotations);

const headerOf = (headers: readonly (readonly [string, string])[], name: string) =>
  headers.find(([key]) => key === name)?.[1];

const decodeProblem = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ code: Schema.String })));
const problemCode = (text: string) => decodeProblem(text).code;

const kindsOf = (calls: readonly Outbound[]) => calls.map(({ audience, kind }) => audience ?? kind);

const spanText = (spans: readonly Tracer.NativeSpan[]) =>
  JSON.stringify(spans.map(({ attributes, name }) => ({ attributes: Object.fromEntries(attributes), name })));

describe('Commerce Search routes: admission before anything is decoded', () => {
  it.effect.each(searchRouteKeys)('refuses a declared body over the limit before the token is read (%s)', (routeKey) =>
    Effect.gen(function* tooLarge() {
      const edge = yield* makeEdge();
      const oversized = { 'content-length': String(maxBodyBytes + 1) };
      const answered = yield* edge.send(routeKey, { headers: oversized });
      expect([answered.status, problemCode(answered.text)]).toEqual([413, 'REQUEST_TOO_LARGE']);
      const invalidToken = yield* edge.send(routeKey, { headers: oversized, token: 'not-a-token' });
      expect([invalidToken.status, problemCode(invalidToken.text)]).toEqual([413, 'REQUEST_TOO_LARGE']);
      expect(edge.owners.calls).toEqual([]);
    }),
  );

  it.effect.each(searchRouteKeys)(
    'refuses a missing token and a token of another use without a call (%s)',
    (routeKey) =>
      Effect.gen(function* unauthenticated() {
        const edge = yield* makeEdge();
        const body = questionOf(routeKey, 'drill');
        const missing = yield* edge.send(routeKey, { body, token: null });
        const otherUse = yield* edge.send(routeKey, { body, token: yield* edge.token('shell_customer_session') });
        for (const answered of [missing, otherUse]) {
          expect([answered.status, problemCode(answered.text)]).toEqual([401, 'STOREFRONT_AUTHENTICATION_FAILED']);
        }
        expect(edge.owners.calls).toEqual([]);
      }),
  );

  it.effect.each(searchRouteKeys)(
    'ends the request at a Storefront Registry answer other than Current, even for an invalid body (%s)',
    (routeKey) =>
      Effect.gen(function* notCurrent() {
        const edge = yield* makeEdge();
        edge.owners.answers.registry = 'NOT_CURRENT';
        const valid = yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
        const undeclared = yield* edge.send(routeKey, { body: { ...questionOf(routeKey, 'drill'), extra: 1 } });
        for (const answered of [valid, undeclared]) {
          expect(problemCode(answered.text)).toBe('STOREFRONT_NOT_CURRENT');
        }
        expect(kindsOf(edge.owners.calls)).toEqual([
          'storefront-registry',
          'registry',
          'storefront-registry',
          'registry',
        ]);
      }),
  );

  it.effect.each(searchRouteKeys)(
    'refuses an undeclared body member of an admitted request without calling Search (%s)',
    (routeKey) =>
      Effect.gen(function* undeclaredMember() {
        const edge = yield* makeEdge();
        const answered = yield* edge.send(routeKey, { body: { ...questionOf(routeKey, 'drill'), extra: 1 } });
        expect([answered.status, problemCode(answered.text)]).toEqual([400, 'REQUEST_INVALID']);
        expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry']);
      }),
  );
});

describe('Commerce Search routes: the question', () => {
  it.effect.each(searchRouteKeys)(
    'asks Storefront Registry first, then Search once, with the question only in that body (%s)',
    (routeKey) =>
      Effect.gen(function* admittedQuestion() {
        const edge = yield* makeEdge();
        const answered = yield* edge.send(routeKey, { body: questionOf(routeKey, canary) });
        expect([answered.status, answered.text]).toEqual([200, JSON.stringify({ state: 'empty_query' })]);
        expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry', searchAudience, 'search']);
        const holders = edge.owners.calls.filter(({ body }) => body.includes(canary));
        expect(holders.map(({ kind, url }) => [kind, url])).toEqual([
          ['search', `${issuer}/${searchAudience}-api/reads/${searchCapabilityOf(routeKey).split('.api.')[1] ?? ''}`],
        ]);
        expect(JSON.parse(holders[0]?.body ?? '{}')).toEqual(ownerQuestionOf(routeKey, canary));
        for (const { headers, url } of edge.owners.calls) {
          expect(url).not.toContain(canary);
          expect(JSON.stringify(headers)).not.toContain(canary);
        }
        expect(JSON.stringify(edge.logs)).not.toContain(canary);
        expect(edge.spans.length).toBeGreaterThan(0);
        expect(spanText(edge.spans)).not.toContain(canary);
        expect(JSON.stringify(answered.headers)).not.toContain(canary);
      }),
  );

  it.effect.each(searchRouteKeys)(
    'never keeps a supplied correlation: the question sent as one stays in the body (%s)',
    (routeKey) =>
      Effect.gen(function* generatedCorrelation() {
        const edge = yield* makeEdge();
        const headers = { 'x-correlation-id': canary };
        const answered = yield* edge.send(routeKey, { body: questionOf(routeKey, canary), headers });
        expect(answered.status).toBe(200);
        const correlationId = headerOf(answered.headers, 'x-correlation-id');
        expect(correlationId).toMatch(uuid);
        expect(correlationId).not.toBe(canary);
        expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry', searchAudience, 'search']);
        for (const { headers: sent, url } of edge.owners.calls) {
          expect(url).not.toContain(canary);
          expect(JSON.stringify(sent)).not.toContain(canary);
          expect(headerOf(sent, 'x-correlation-id')).toBe(correlationId);
        }
        expect(recordsOf(edge.logs)).toMatchObject([{ correlationId, routeKey }]);
        expect(JSON.stringify(edge.logs)).not.toContain(canary);

        edge.owners.answers.registry = 'NOT_CURRENT';
        const refused = yield* edge.send(routeKey, { body: questionOf(routeKey, canary), headers });
        const refusedCorrelation = headerOf(refused.headers, 'x-correlation-id');
        expect(refusedCorrelation).toMatch(uuid);
        expect(JSON.parse(refused.text)).toMatchObject({
          code: 'STOREFRONT_NOT_CURRENT',
          correlationId: refusedCorrelation,
        });
        expect(refused.text).not.toContain(canary);
      }),
  );

  it.effect.each(searchRouteKeys)(
    'answers a Search outage as the retryable SEARCH_UNAVAILABLE and names Commerce Search as the failed owner (%s)',
    (routeKey) =>
      Effect.gen(function* searchOutage() {
        const edge = yield* makeEdge();
        edge.owners.answers.searchStatus = 503;
        const answered = yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
        expect([answered.status, problemCode(answered.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
        expect(JSON.parse(answered.text)).toMatchObject({ retryable: true });
        expect(recordsOf(edge.logs)).toMatchObject([
          {
            failedOwner: searchAudience,
            outcomeCode: 'SEARCH_UNAVAILABLE',
            ownerCapability: searchCapabilityOf(routeKey),
            ownersCalled: ['storefront-registry', searchAudience],
            routeKey,
          },
        ]);
      }),
  );
});

const productRef = catalogRef('product', productId);
const variantRef = catalogRef('variant', variantId);

describe('Commerce Search routes: the answer', () => {
  it.effect.each(['search.list', 'search.full'] as const)(
    'refuses a continuation Search no longer serves as SEARCH_RESTART_REQUIRED (%s)',
    (routeKey) =>
      Effect.gen(function* restartRequired() {
        const edge = yield* makeEdge();
        edge.owners.answers.search = { state: 'restart_required' };
        const answered = yield* edge.send(routeKey, { body: { ...questionOf(routeKey, 'drill'), cursor: 'stale' } });
        expect([answered.status, problemCode(answered.text)]).toEqual([409, 'SEARCH_RESTART_REQUIRED']);
        expect(recordsOf(edge.logs)).toMatchObject([{ outcomeCode: 'SEARCH_RESTART_REQUIRED', routeKey }]);
      }),
  );

  it.effect('projects a Product search answer field by field', () =>
    Effect.gen(function* productSearch() {
      const edge = yield* makeEdge();
      edge.owners.answers.search = {
        appliedSort: 'TITLE_ASC',
        facets: [
          {
            key: { kind: 'brand' },
            kind: 'values',
            values: [{ count: 3, value: { brandRef: catalogRef('brand', brandId), kind: 'brand' } }],
          },
        ],
        products: {
          hits: [
            {
              identity: { kind: 'product', productRef },
              matchReasons: [
                { codeKind: 'sku', kind: 'current_code', target: { kind: 'variant', variantRef } },
                { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'prefix' },
              ],
              targetHint: { kind: 'variant', variantRef },
              title: 'Drill',
            },
          ],
          next: 'next-page',
          total: { kind: 'exact', value: 7 },
        },
        state: 'results',
      };
      const answered = yield* edge.send('search.list', { body: questionOf('search.list', 'drill') });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.text)).toEqual({
        facets: [{ key: { kind: 'brand' }, kind: 'values', values: [{ count: 3, value: { brandId, kind: 'brand' } }] }],
        items: [
          {
            matches: [
              { code: 'SKU', historical: false, kind: 'code' },
              { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'PREFIX' },
            ],
            name: 'Drill',
            productId,
            target: { kind: 'variant', variantId },
          },
        ],
        nextCursor: 'next-page',
        sort: 'TITLE_ASC',
        state: 'results',
        total: 7,
      });
    }),
  );

  it.effect('keeps a group Search turned off as its typed disabled state', () =>
    Effect.gen(function* fullSearch() {
      const edge = yield* makeEdge();
      edge.owners.answers.search = {
        categories: { state: 'disabled' },
        content: { hits: [], state: 'ready' },
        products: { hits: [], state: 'ready' },
        state: 'results',
      };
      const answered = yield* edge.send('search.full', { body: questionOf('search.full', 'drill') });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.text)).toEqual({
        categories: { state: 'disabled' },
        content: { items: [], state: 'ready' },
        products: { items: [] },
        state: 'results',
      });
    }),
  );
});
