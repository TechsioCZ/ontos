import { STOREFRONT_RESPONSE_BYTES } from '../../src/integrations/storefront-owner/storefront-owner-response-budget.service.ts';
import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import { StorefrontChannelBoundary } from '@app/commerce-storefront-api-contracts/channel-boundary';
import { StorefrontChannelRequest } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import { ModuleStateGateLive, TenantModuleStateService, defineTenantModuleEntrypoint } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { leaksOfTelemetry } from '@app/core-runtime/testing/telemetry-surface-scan';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, STOREFRONT_ACCESS_TOKEN_USE } from '@app/shared-contracts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import {
  Cause,
  Clock,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Metric,
  Queue,
  Redacted,
  Result,
  Schema,
  Struct,
  Tracer,
} from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { ChannelClientSlotsLive } from '../../api/ingress/channel-concurrency.ts';
import { SearchReadSharesLive } from '../../api/ingress/search-read-shares.ts';
import {
  boundedOwnerFetch,
  callStorefrontOwner,
  markIdempotentReplay,
  oversizedResponseCause,
  publicRead,
  storefrontChannelBoundaryLive,
} from '../../api/ingress/channel-gateway.ts';
import {
  CHANGE_BODY_CEILING_BYTES,
  channelRouteOwnerAttempts,
  channelRoutes,
} from '../../api/ingress/channel-routes.ts';
import type { ChannelRouteKey } from '../../api/ingress/channel-routes.ts';
import { mapAssortmentReadFailure, mapOwnerChangeFailure } from '../../api/ingress/owner-outcome-mapping.ts';
import { finishByOf } from '../../api/ingress/visible-product.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { portalSession } from './storefront-wire-edge.ts';

/*
 * The whole edge boundary over HTTP, with a signed storefront token, a controlled clock and a Shell whose answers the
 * test gives. Each probe route has the key of a published route, and so its limits and admission; its handler is the
 * test's own.
 */

const issuer = 'https://shell.example.test';
const shellBaseUrl = `${issuer}/shell-super-app-api`;
const frozenMillis = 1_700_000_000_000;
const deadlineMillis = 5000;
const maxBodyBytes = 8;
const maxOwnerAttempts = 2;
const probeAnswer = Schema.Unknown;

const probeGroup = <const Name extends 'context' | 'me'>(name: Name) =>
  HttpApiGroup.make(name)
    .add(HttpApiEndpoint.post('read', `/${name}`, { success: probeAnswer }))
    .middleware(StorefrontChannelBoundary);
const probeApi = HttpApi.make('ChannelBoundaryProbe')
  .add(probeGroup('context'))
  .add(probeGroup('me'))
  .add(
    HttpApiGroup.make('search')
      .add(HttpApiEndpoint.post('list', '/search', { success: probeAnswer }))
      .middleware(StorefrontChannelBoundary),
  );

type Handle = (
  channel: StorefrontChannelRequestContext,
) => Effect.Effect<string, StorefrontProblem, HttpServerRequest.HttpServerRequest>;

const answer = (handle: Handle) => () => StorefrontChannelRequest.pipe(Effect.flatMap(handle));

const entrypoint = (group: string, access: 'read' | 'write' = 'read') =>
  defineTenantModuleEntrypoint({
    access,
    authorization: { kind: 'authenticated_principal' },
    entrypointKey: `commerce.storefront-api.api.${group}`,
    moduleKey: 'commerce.storefront-api',
    role: 'api',
  });

const limitOf = (routeKey: ChannelRouteKey, millis: number) => ({
  deadlineMillis: millis,
  maxBodyBytes,
  maxOwnerAttempts: Math.max(maxOwnerAttempts, channelRouteOwnerAttempts(routeKey)),
});

const routeLimitEntries = (millis: number) =>
  Struct.keys(channelRoutes).map((routeKey) => [routeKey, limitOf(routeKey, millis)] as const);

const routeLimitsOf = (millis: number) => JSON.stringify(Object.fromEntries(routeLimitEntries(millis)));

const routeLimitsWithout = (routeKey: string) =>
  JSON.stringify(Object.fromEntries(routeLimitEntries(deadlineMillis).filter(([key]) => key !== routeKey)));

const routeLimitsWithBodyLimit = (routeKey: string, bytes: number) =>
  JSON.stringify(
    Object.fromEntries(
      routeLimitEntries(deadlineMillis).map(([key, limit]) => [
        key,
        key === routeKey ? { ...limit, maxBodyBytes: bytes } : limit,
      ]),
    ),
  );

const routeLimitsWithUnusable = (routeKey: string) =>
  JSON.stringify(
    Object.fromEntries(
      routeLimitEntries(deadlineMillis).map(([key, limit]) => [key, key === routeKey ? { deadlineMillis: 0 } : limit]),
    ),
  );

interface ClientIdentity {
  /** The client's API key its token was issued for. */
  readonly credentialRef?: string;
  readonly principalId: string;
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

const shopA: ClientIdentity = {
  principalId: '40000000-0000-4000-8000-000000000001',
  sellingLegalEntityId: '70000000-0000-4000-8000-000000000001',
  storefrontAppId: 'shop-a',
  tenantId: '50000000-0000-4000-8000-000000000001',
};
const shopB: ClientIdentity = {
  ...shopA,
  principalId: '40000000-0000-4000-8000-000000000002',
  storefrontAppId: 'shop-b',
};

const json = (status: number, body: Schema.JsonObject) =>
  Response.json(body, {
    headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
    status,
  });

/**
 * Shell and Storefront Registry. While held, every delegation waits; `release` answers the waiting ones as a Shell
 * outage and stops holding. Otherwise the credential is issued and the application is Current.
 */
const makeOwners = Effect.fnUntraced(function* makeOwners(compositionRevision: string, issuedMillis: number) {
  const arrivals = yield* Queue.unbounded<number>();
  const waiting: ((response: Response) => void)[] = [];
  /** The headers of every outbound call, by its path. */
  const calls: (readonly [pathname: string, headers: Headers])[] = [];
  const state = { delegations: 0, holding: false };
  let refusal: Response | null = null;
  let registryAnswer: Response | null = null;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push([new URL(request.url).pathname, request.headers]);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith('/api/portal-auth/get-session')) {
      return json(200, { session: portalSession, state: 'authenticated' });
    }
    if (
      pathname.endsWith('/auth/delegated/gateway-context') ||
      pathname.endsWith('/auth/identity/external/gateway-context')
    ) {
      state.delegations += 1;
      if (refusal !== null) {
        return refusal.clone();
      }
      if (state.holding) {
        const held = Promise.withResolvers<Response>();
        waiting.push(held.resolve);
        Queue.offerUnsafe(arrivals, state.delegations);
        return await held.promise;
      }
      return json(200, {
        apiBaseUrl: '/storefront-registry-api',
        compositionRevision,
        expiresAt: Math.floor(issuedMillis / 1000) + 60,
        token: 'delegated',
      });
    }
    if (registryAnswer !== null) {
      return registryAnswer.clone();
    }
    const asked = Schema.decodeUnknownSync(CurrentStorefrontApplicationRequestSchema)(await request.json());
    return json(200, {
      ...asked,
      allowedChannels: ['B2C', 'B2B'],
      allowedOrigins: [],
      effectiveInterval: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
      lifecycle: 'ACTIVE',
      observedAt: asked.effectiveAt,
      outcome: 'CURRENT',
      ownerRevision: '1',
    });
  };
  return {
    calls,
    hold: () => {
      state.holding = true;
    },
    /** Answers every further delegation with this refusal. */
    refuse: (response: Response) => {
      refusal = response;
    },
    /** Answers every Storefront Registry read with this response. */
    answerRegistry: (response: Response) => {
      registryAnswer = response;
    },
    release: () => {
      state.holding = false;
      for (const resolve of waiting.splice(0)) {
        resolve(json(503, { status: 503, title: 'unavailable' }));
      }
    },
    state,
    /** Answers further delegations again; the ones already held stay held. */
    stopHolding: () => {
      state.holding = false;
    },
    /** The outbound transport of the edge under test. */
    transport: Layer.succeed(FetchHttpClient.Fetch, fetch),
    /** Waits until `count` further delegations are held. */
    waitingFor: (count: number) => Queue.takeN(arrivals, count),
  };
});

interface EdgeOptions {
  /** The access class the route groups are declared with. */
  readonly access?: 'read' | 'write';
  readonly environment?: Readonly<Record<string, string>>;
  readonly handle?: Handle;
  readonly moduleState?: 'active' | 'deprecated' | 'read_only';
  /** What the `context` route answers as the published public read, in place of `handle`. */
  readonly published?: (channel: StorefrontChannelRequestContext) => Effect.Effect<unknown, StorefrontProblem>;
  /** With the platform's request logger, which, as in the runtime, brings its server span. */
  readonly serverSpan?: boolean;
}

/** What the edge's host composes and what it calls: a signing Shell, an active module and the owners above. */
const makeWorld = Effect.fnUntraced(function* makeWorld(moduleState: 'active' | 'deprecated' | 'read_only' = 'active') {
  const nowMillis = yield* Clock.currentTimeMillis;
  const issuedAt = Math.floor(nowMillis / 1000);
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
  const owners = yield* makeOwners(composition.composition.revision, nowMillis);
  const stateReads: string[] = [];

  const gateLive = ModuleStateGateLive.pipe(
    Layer.provide(
      Layer.succeed(TenantModuleStateService, {
        getTenantModuleStates: (tenantId) =>
          Effect.sync(() => {
            stateReads.push(tenantId);
            return [{ moduleKey: 'commerce.storefront-api', state: moduleState }];
          }),
        listActiveTenantModules: () => Effect.die('not used'),
        listTenantModuleStates: () => Effect.die('not used'),
      }),
    ),
  );
  const hostLive = Layer.mergeAll(
    gateLive,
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
  );

  const token = Effect.fnUntraced(function* sign(client: ClientIdentity, key: typeof privateKey = privateKey) {
    return yield* Effect.promise(
      async () =>
        await new SignJWT({
          compositionRevision: composition.composition.revision,
          principal: {
            authBindingId: '30000000-0000-4000-8000-000000000001',
            authContextRef: client.credentialRef ?? 'storefront-key',
            authenticationNamespaceId: 'ontos.identity.better-auth.v1',
            authMethod: 'api_key',
            legalEntityId: client.sellingLegalEntityId,
            principalId: client.principalId,
            tenantId: client.tenantId,
            trustedStorefrontId: client.storefrontAppId,
            trustedStorefrontResourceId: '80000000-0000-4000-8000-000000000001',
          },
          targetBuildMarker: ultramodernApiMarker.buildMarker,
          tokenUse: STOREFRONT_ACCESS_TOKEN_USE,
          ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
        })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'edge', typ: 'JWT' })
          .setIssuer(issuer)
          .setAudience('commerce-storefront-api')
          .setSubject(client.principalId)
          .setIssuedAt(issuedAt)
          .setExpirationTime(issuedAt + 300)
          .setJti('60000000-0000-4000-8000-000000000001')
          .sign(key),
    );
  });

  return { hostLive, owners, stateReads, token };
});

/**
 * The app host hands the edge its own module credential on its private channel, as it does every caller's; the edge
 * never reads a key from its environment. The first edge of this file claims the slot, and the key stays for the rest.
 */
const handOverEdgeKey = claimHostedModuleCredentials(['commerce-storefront-api']).pipe(
  Effect.flatMap((receiver) =>
    receiver.accept({
      credentials: { 'commerce-storefront-api': Redacted.make('commerce-storefront-api-module-key') },
      schemaVersion: 1,
    }),
  ),
  Effect.catchTag('HostedModuleCredentialsSealedError', () => Effect.void),
);

const environmentOf = (environment: Readonly<Record<string, string>>) =>
  ConfigProvider.fromUnknown({
    ONTOS_SHELL_GATEWAY_BASE_URL: shellBaseUrl,
    ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimitsOf(deadlineMillis),
    ...environment,
  });

const makeEdge = Effect.fnUntraced(function* makeEdge({
  access = 'read',
  environment = {},
  handle = () => Effect.succeed('served'),
  moduleState = 'active',
  published,
  serverSpan = false,
}: EdgeOptions = {}) {
  yield* handOverEdgeKey;
  yield* TestClock.setTime(frozenMillis);
  const { hostLive, owners, stateReads, token } = yield* makeWorld(moduleState);
  const clock = yield* Clock.Clock;
  const groupsLive = Layer.mergeAll(
    HttpApiBuilder.group(probeApi, 'context', (handlers) =>
      handlers.handle(
        'read',
        published === undefined
          ? answer(handle)
          : publicRead({ channels: ['B2C', 'B2B'], routeKey: 'context.read' }, (_request, channel) =>
              published(channel),
            ),
      ),
    ).pipe(Layer.provide(storefrontChannelBoundaryLive(entrypoint('context', access)))),
    HttpApiBuilder.group(probeApi, 'search', (handlers) => handlers.handle('list', answer(handle))).pipe(
      Layer.provide(storefrontChannelBoundaryLive(entrypoint('search'))),
    ),
    HttpApiBuilder.group(probeApi, 'me', (handlers) => handlers.handle('read', answer(handle))).pipe(
      Layer.provide(storefrontChannelBoundaryLive(entrypoint('me', access))),
    ),
  );
  const web = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(probeApi).pipe(
          // As in the runtime: every route group shares the one count of requests in flight.
          Layer.provide(
            groupsLive.pipe(Layer.provide(Layer.mergeAll(hostLive, ChannelClientSlotsLive, SearchReadSharesLive))),
          ),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(nodeCryptoLayer),
        ),
        { disableLogger: !serverSpan },
      ),
    ),
    (resource) =>
      Effect.promise(async () => {
        owners.release();
        await resource.dispose();
      }),
  );

  /** Every log entry the edge writes while it answers. */
  const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const capture = Logger.make((options) => {
    logs.push(Logger.formatStructured.log(options));
  });
  const requestContext = Context.merge(
    yield* Layer.build(owners.transport),
    Context.make(Clock.Clock, clock).pipe(
      Context.add(ConfigProvider.ConfigProvider, environmentOf(environment)),
      Context.add(Logger.CurrentLoggers, new Set([capture])),
    ),
  );

  interface Sent {
    readonly body?: BodyInit;
    readonly group?: 'context' | 'me' | 'search';
    readonly headers?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
    readonly token?: string;
  }

  /** Starts one request and answers its response once there is one. */
  const send = Effect.fnUntraced(function* send(client: ClientIdentity, sent: Sent = {}) {
    const bearer = sent.token ?? (yield* token(client));
    const init: RequestInit & { readonly duplex: 'half' } = {
      body: sent.body ?? null,
      duplex: 'half',
      headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', ...sent.headers },
      method: 'POST',
      signal: sent.signal ?? null,
    };
    const request = new Request(`https://edge.example.test/${sent.group ?? 'context'}`, init);
    const response = web.handler(request, requestContext);
    return Effect.promise(async () => {
      const received = await response;
      return {
        cacheControl: received.headers.get('cache-control'),
        replayed: received.headers.get('idempotent-replayed'),
        retryAfter: received.headers.get('retry-after'),
        status: received.status,
        text: await received.text(),
      };
    });
  });

  const get = (client: ClientIdentity, sent?: Sent) => send(client, sent).pipe(Effect.flatten);

  /** Starts requests that stay in flight at their first owner call. */
  const occupy = Effect.fnUntraced(function* occupy(client: ClientIdentity, count: number, sent: Sent = {}) {
    owners.hold();
    const pending = yield* Effect.forEach(Array.from({ length: count }), () => send(client, sent));
    yield* owners.waitingFor(count);
    return pending;
  });

  return { get, logs, occupy, owners, send, stateReads, token };
});

const limitVariable = 'ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT';

const edgeWithLimit = (limit: number, options: EdgeOptions = {}) =>
  makeEdge({ ...options, environment: { [limitVariable]: String(limit), ...options.environment } });

const askOneOwner: Handle = (channel) => channel.delegate('commerce-catalog').pipe(Effect.as('served'));

/** Every request of this edge calls one owner itself; the shared Current application is already held. */
const askingEdge = Effect.fnUntraced(function* askingEdge(limit?: number) {
  const edge = yield* limit === undefined
    ? makeEdge({ handle: askOneOwner })
    : edgeWithLimit(limit, { handle: askOneOwner });
  expect((yield* edge.get(shopA)).status).toBe(200);
  return { ...edge, held: () => edge.owners.state.delegations - 2 };
});

const saturated = { cacheControl: 'no-store', retryAfter: '1', status: 429 };

describe('Commerce Storefront trace context', () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

  it.effect('continues the trace of the request on its Shell exchange and its owner calls', () =>
    Effect.gen(function* forwardsTrace() {
      const edge = yield* makeEdge({ serverSpan: true });
      const headers = { traceparent: `00-${traceId}-00f067aa0ba902b7-01`, 'x-correlation-id': 'support-42' };
      expect((yield* edge.get(shopA, { headers })).status).toBe(200);
      expect(edge.owners.calls.length).toBeGreaterThanOrEqual(2);
      const parent = edge.owners.calls[0]?.[1].get('traceparent');
      expect(parent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`, 'u'));
      expect(parent).not.toBe(headers.traceparent);
      for (const [pathname, sent] of edge.owners.calls) {
        expect(sent.get('traceparent'), pathname).toBe(parent);
        expect(sent.has('b3'), pathname).toBe(false);
        expect(sent.get('x-trace-id'), pathname).toBe(traceId);
        expect(sent.get('x-correlation-id'), pathname).toBe('support-42');
      }
    }),
  );

  it.effect('starts a trace of its own when the request states none that is valid', () =>
    Effect.gen(function* startsTrace() {
      const edge = yield* makeEdge({ serverSpan: true });
      expect((yield* edge.get(shopA, { headers: { traceparent: 'not-a-trace' } })).status).toBe(200);
      const traces = edge.owners.calls.map(([, sent]) => sent.get('x-trace-id'));
      expect(traces[0]).toMatch(/^[0-9a-f]{32}$/u);
      expect(new Set(traces).size).toBe(1);
      for (const [pathname, sent] of edge.owners.calls) {
        expect(sent.get('traceparent')?.split('-')[1], pathname).toBe(traces[0]);
      }
    }),
  );
});

describe('Commerce Storefront requests in flight per client', () => {
  it.effect('refuses the request over the limit before any owner or module call, as the retryable limit', () =>
    Effect.gen(function* overTheLimit() {
      const edge = yield* askingEdge(2);
      edge.owners.hold();
      const first = yield* edge.send(shopA);
      const second = yield* edge.send(shopA);
      yield* edge.owners.waitingFor(2);
      const stateReads = edge.stateReads.length;
      const refused = yield* edge.get(shopA);
      expect(refused).toMatchObject(saturated);
      expect(JSON.parse(refused.text)).toMatchObject({
        code: 'REQUEST_LIMIT_EXCEEDED',
        messageKey: 'storefront.request.limitExceeded',
        retryable: true,
        status: 429,
      });
      expect(edge.held()).toBe(2);
      expect(edge.stateReads).toHaveLength(stateReads);
      edge.owners.release();
      expect([(yield* first).status, (yield* second).status]).toEqual([503, 503]);
    }),
  );

  it.effect('counts by the verified application and Tenant only, across every route of the edge', () =>
    Effect.gen(function* keyedByIdentity() {
      const edge = yield* edgeWithLimit(1);
      edge.owners.hold();
      const held = yield* edge.send(shopA);
      yield* edge.owners.waitingFor(1);
      // Another route, seller, principal, Channel or caller-stated header is the same client.
      for (const sent of [
        { group: 'me' as const },
        { headers: { 'ontos-channel': 'B2B', 'x-correlation-id': 'shop-b', 'x-forwarded-for': '203.0.113.9' } },
      ]) {
        expect(yield* edge.get(shopA, sent)).toMatchObject(saturated);
      }
      const otherSeller = { ...shopA, sellingLegalEntityId: '70000000-0000-4000-8000-000000000002' };
      expect(yield* edge.get({ ...otherSeller, principalId: shopB.principalId })).toMatchObject(saturated);
      // Another application, or the same one of another Tenant, has its own allowance.
      const others = [
        yield* edge.send(shopB),
        yield* edge.send({ ...shopA, tenantId: '50000000-0000-4000-8000-000000000002' }),
      ];
      yield* edge.owners.waitingFor(2);
      edge.owners.release();
      for (const response of [held, ...others]) {
        expect((yield* response).status).toBe(503);
      }
    }),
  );

  it.effect('lets an unauthenticated or invalid request take and learn nothing of an allowance', () =>
    Effect.gen(function* unauthenticated() {
      const edge = yield* askingEdge(2);
      edge.owners.hold();
      const first = yield* edge.send(shopA);
      yield* edge.owners.waitingFor(1);
      const foreign = yield* Effect.promise(async () => await generateKeyPair('Ed25519'));
      const forged = yield* edge.token(shopA, foreign.privateKey);
      const attempts = [forged, 'not-a-token', ''];
      for (const token of attempts) {
        expect(yield* edge.get(shopA, { token })).toMatchObject({ retryAfter: null, status: 401 });
      }
      // The second slot is still free.
      const second = yield* edge.send(shopA);
      yield* edge.owners.waitingFor(1);
      // A saturated client's forged twin is still told only that it is unauthenticated.
      expect(yield* edge.get(shopA, { token: forged })).toMatchObject({ retryAfter: null, status: 401 });
      edge.owners.release();
      expect([(yield* first).status, (yield* second).status]).toEqual([503, 503]);
    }),
  );

  it.effect('frees the slot after a success, a refusal and a defect', () =>
    Effect.gen(function* freed() {
      const outcomes: Handle[] = [
        () => Effect.succeed('served'),
        (channel) => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' }),
        () => Effect.die('handler defect'),
        () => Effect.succeed('served'),
      ];
      const edge = yield* edgeWithLimit(1, {
        handle: (channel) => (outcomes.shift() ?? (() => Effect.succeed('served')))(channel),
      });
      const statuses: number[] = [];
      for (let request = 0; request < 4; request += 1) {
        statuses.push((yield* edge.get(shopA)).status);
      }
      expect(statuses).toEqual([200, 503, 500, 200]);
    }),
  );

  it.effect('frees the slot when the route deadline ends the request', () =>
    Effect.gen(function* timedOut() {
      const edge = yield* edgeWithLimit(1);
      const [held] = yield* edge.occupy(shopA, 1);
      expect(yield* edge.get(shopA)).toMatchObject(saturated);
      yield* TestClock.adjust(deadlineMillis);
      expect(held === undefined ? undefined : (yield* held).status).toBe(504);
      edge.owners.release();
      expect((yield* edge.get(shopA)).status).toBe(200);
    }),
  );

  it.effect('frees the slot when the request is interrupted', () =>
    Effect.gen(function* interrupted() {
      const edge = yield* edgeWithLimit(1);
      const abort = new AbortController();
      const [held] = yield* edge.occupy(shopA, 1, { signal: abort.signal });
      abort.abort();
      if (held !== undefined) {
        yield* held;
      }
      edge.owners.release();
      expect((yield* edge.get(shopA)).status).toBe(200);
    }),
  );

  it.effect('admits 32 requests of one client without configuration and refuses the next', () =>
    Effect.gen(function* byDefault() {
      const edge = yield* askingEdge();
      const held = yield* edge.occupy(shopA, 32);
      expect(edge.held()).toBe(32);
      expect(yield* edge.get(shopA)).toMatchObject(saturated);
      edge.owners.release();
      yield* Effect.all(held);
    }),
  );

  it.effect('answers unavailable for a stated limit that is not a positive whole number', () =>
    Effect.gen(function* unusableLimit() {
      const edge = yield* makeEdge({ environment: { [limitVariable]: '0' } });
      const response = yield* edge.get(shopA);
      expect(response.status).toBe(503);
      expect(response.text).toContain('STOREFRONT_CONFIGURATION_UNAVAILABLE');
      expect(edge.owners.state.delegations).toBe(0);
    }),
  );
});

const rateVariable = 'ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT';

const edgeWithRate = (requests: number, windowSeconds: number, options: EdgeOptions = {}) =>
  makeEdge({ ...options, environment: { [rateVariable]: JSON.stringify({ requests, windowSeconds }) } });

describe('Commerce Storefront request rate per client', () => {
  it.effect('refuses the request over the rate before any owner or module call, stating when to try again', () =>
    Effect.gen(function* overTheRate() {
      const edge = yield* edgeWithRate(2, 10);
      expect([(yield* edge.get(shopA)).status, (yield* edge.get(shopA)).status]).toEqual([200, 200]);
      const { delegations } = edge.owners.state;
      const stateReads = edge.stateReads.length;
      const refused = yield* edge.get(shopA);
      expect(refused).toMatchObject({ cacheControl: 'no-store', retryAfter: '5', status: 429 });
      expect(JSON.parse(refused.text)).toMatchObject({
        code: 'REQUEST_LIMIT_EXCEEDED',
        messageKey: 'storefront.request.limitExceeded',
        retryable: true,
        status: 429,
      });
      expect(edge.owners.state.delegations).toBe(delegations);
      expect(edge.stateReads).toHaveLength(stateReads);

      // A refused request spends nothing, so the stated delay is enough.
      yield* TestClock.adjust('5 seconds');
      expect((yield* edge.get(shopA)).status).toBe(200);
      expect((yield* edge.get(shopA)).status).toBe(429);
    }),
  );

  it.effect('takes nothing from a client when the clock is stepped back', () =>
    Effect.gen(function* steppedClock() {
      const edge = yield* edgeWithRate(2, 10);
      yield* TestClock.setTime(frozenMillis + 60_000);
      expect((yield* edge.get(shopA)).status).toBe(200);
      yield* TestClock.setTime(frozenMillis);
      expect((yield* edge.get(shopA)).status).toBe(200);
    }),
  );

  it.effect('counts each connected storefront application and Tenant by itself', () =>
    Effect.gen(function* keyedByClient() {
      const edge = yield* edgeWithRate(1, 60);
      expect((yield* edge.get(shopA)).status).toBe(200);
      // Another principal, seller, route or Channel of the same application shares its rate.
      expect((yield* edge.get({ ...shopA, principalId: shopB.principalId }, { group: 'me' })).status).toBe(429);
      expect((yield* edge.get(shopB)).status).toBe(200);
      expect((yield* edge.get({ ...shopA, tenantId: '50000000-0000-4000-8000-000000000002' })).status).toBe(200);
    }),
  );

  it.effect('counts nothing for a request without a valid token', () =>
    Effect.gen(function* unauthenticated() {
      const edge = yield* edgeWithRate(1, 60);
      for (const token of ['not-a-token', '', 'not-a-token']) {
        expect(yield* edge.get(shopA, { token })).toMatchObject({ retryAfter: null, status: 401 });
      }
      expect((yield* edge.get(shopA)).status).toBe(200);
    }),
  );

  it.effect('answers unavailable for a stated rate it cannot use', () =>
    Effect.gen(function* unusableRate() {
      for (const value of ['many', '{"requests":0,"windowSeconds":1}', '{"requests":1}']) {
        const edge = yield* makeEdge({ environment: { [rateVariable]: value } });
        const response = yield* edge.get(shopA);
        expect(response.status, value).toBe(503);
        expect(response.text, value).toContain('STOREFRONT_CONFIGURATION_UNAVAILABLE');
        expect(edge.owners.state.delegations, value).toBe(0);
      }
    }),
  );
});

describe('Commerce Storefront runtime', () => {
  // The runtime keeps the real clock, so the held request gets a deadline no load can reach within this test.
  it.live('holds one allowance per client for all of its published routes', () =>
    Effect.gen(function* publishedRoutes() {
      const { hostLive, owners, token } = yield* makeWorld();
      const runtime = makeCommerceStorefrontApiApiRuntime(hostLive);
      const environment = environmentOf({
        [limitVariable]: '1',
        ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimitsOf(600_000),
      });
      const web = yield* Effect.acquireRelease(
        Effect.promise(
          async () =>
            await createEffectBffTestHandler({
              module: {
                default: defineEffectBff({
                  ...runtime,
                  layer: runtime.layer.pipe(
                    Layer.provideMerge(ConfigProvider.layer(environment)),
                    Layer.provideMerge(owners.transport),
                  ),
                }),
              },
              prefix: '/commerce-storefront-api-api',
            }),
        ),
        (resource) =>
          Effect.promise(async () => {
            owners.release();
            await resource.dispose();
          }),
      );
      const bearer = yield* token(shopA);
      const send = async (path: string) =>
        await web.handler(
          new Request(`https://edge.example.test/commerce-storefront-api-api/storefront/v1${path}`, {
            headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C' },
          }),
        );
      owners.hold();
      const held = send('/context');
      yield* owners.waitingFor(1);
      for (const path of ['/context', '/me', '/products', '/retail-profiles/11111111-1111-4111-8111-111111111111']) {
        const refused = yield* Effect.promise(async () => await send(path));
        expect([path, refused.status, refused.headers.get('retry-after')]).toEqual([path, 429, '1']);
      }
      expect(owners.state.delegations).toBe(1);
      owners.release();
      expect((yield* Effect.promise(async () => await held)).status).toBe(503);
    }),
  );
});

const declared = (length: number) => ({ headers: { 'content-length': String(length) } });

const readBodyLength: Handle = () =>
  HttpServerRequest.HttpServerRequest.pipe(
    Effect.flatMap((request) => Effect.orDie(request.arrayBuffer)),
    Effect.map((body) => String(body.byteLength)),
  );

/** A body of `length` bytes that declares no length. */
const streamed = (length: number) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(new Uint8Array(length));
      controller.close();
    },
  });

describe('Commerce Storefront Current application', () => {
  it.effect('is one Registry answer for the reads of five seconds', () =>
    Effect.gen(function* sharedByReads() {
      const edge = yield* makeEdge();
      expect((yield* edge.get(shopA)).status).toBe(200);
      yield* TestClock.adjust(2000);
      expect((yield* edge.get(shopA)).status).toBe(200);
      expect(edge.owners.state.delegations).toBe(1);
      // Another storefront is another answer.
      expect((yield* edge.get(shopB)).status).toBe(200);
      expect(edge.owners.state.delegations).toBe(2);
      yield* TestClock.adjust(5000);
      expect((yield* edge.get(shopA)).status).toBe(200);
      expect(edge.owners.state.delegations).toBe(3);
    }),
  );
});

it.effect('admits a token of another company or credential itself, whatever it shares with the first', () =>
  Effect.gen(function* ownAdmission() {
    const edge = yield* makeEdge();
    expect((yield* edge.get(shopA)).status).toBe(200);
    edge.owners.refuse(json(403, { code: 'gateway_context_denied', status: 403 }));
    // Served on the answer shared a moment ago.
    expect((yield* edge.get(shopA)).status).toBe(200);
    for (const other of [
      { ...shopA, sellingLegalEntityId: '70000000-0000-4000-8000-000000000002' },
      { ...shopA, credentialRef: 'revoked-key' },
    ]) {
      expect((yield* edge.get(other)).status).not.toBe(200);
    }
  }),
);

it.effect('names the reads of five seconds as one request to Shell, so they share one client binding read', () =>
  Effect.gen(function* oneName() {
    const edge = yield* askingEdge();
    const names = () =>
      new Set(
        edge.owners.calls.flatMap(([pathname, sent]) =>
          pathname.endsWith('/auth/delegated/gateway-context') ? [sent.get('x-ontos-storefront-request')] : [],
        ),
      );
    yield* TestClock.adjust(4999);
    expect((yield* edge.get(shopA)).status).toBe(200);
    // The renewal of the shared Current application asks under a name of its own.
    const shared = names().size;
    expect(shared).toBeLessThanOrEqual(2);
    yield* TestClock.adjust(1);
    expect((yield* edge.get(shopA)).status).toBe(200);
    expect(names().size).toBe(shared + 1);
  }),
);

describe('Commerce Storefront request budgets', () => {
  it.effect('admits a declared body at the size limit and refuses one byte over before the token is read', () =>
    Effect.gen(function* declaredSize() {
      const edge = yield* makeEdge();
      expect((yield* edge.get(shopA, declared(maxBodyBytes))).status).toBe(200);
      const { delegations } = edge.owners.state;
      const over = yield* edge.get(shopA, { ...declared(maxBodyBytes + 1), token: 'not-a-token' });
      expect(over.status).toBe(413);
      expect(over.text).toContain('REQUEST_TOO_LARGE');
      expect(edge.owners.state.delegations).toBe(delegations);
    }),
  );

  it.effect('reads an undeclared body at the size limit and refuses one byte over', () =>
    Effect.gen(function* streamedSize() {
      const edge = yield* makeEdge({ handle: readBodyLength });
      const within = yield* edge.get(shopA, { body: streamed(maxBodyBytes) });
      expect([within.status, within.text]).toEqual([200, JSON.stringify(String(maxBodyBytes))]);
      const over = yield* edge.get(shopA, { body: streamed(maxBodyBytes + 1) });
      expect(over.status).toBe(413);
      expect(over.text).toContain('REQUEST_TOO_LARGE');
    }),
  );

  it.effect('makes owner attempts up to the budget and refuses the next without calling anyone', () =>
    Effect.gen(function* attempts() {
      // Admission takes one attempt itself: asking the Current application.
      let further = maxOwnerAttempts - 1;
      const edge = yield* makeEdge({
        handle: (channel) =>
          Effect.suspend(() =>
            Effect.forEach(Array.from({ length: further }), () => channel.delegate('commerce-catalog'), {
              discard: true,
            }),
          ).pipe(Effect.as('served')),
      });
      expect((yield* edge.get(shopA)).status).toBe(200);
      expect(edge.owners.state.delegations).toBe(maxOwnerAttempts);
      // The Current application is shared now, so the whole budget is the route's.
      further = maxOwnerAttempts + 1;
      const over = yield* edge.get(shopA);
      expect(over.status).toBe(429);
      expect(over.text).toContain('REQUEST_LIMIT_EXCEEDED');
      expect(edge.owners.state.delegations).toBe(2 * maxOwnerAttempts);
    }),
  );

  it.effect('shares the signed listing budget across Registry, customer and workload exchanges per request', () =>
    Effect.gen(function* signedBudget() {
      const limits = Object.fromEntries(routeLimitEntries(deadlineMillis));
      const body = JSON.stringify({ retail: {} });
      let further = 8;
      const edge = yield* makeEdge({
        environment: {
          ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: `${issuer}/commerce-customer-context-api`,
          ONTOS_STOREFRONT_ROUTE_LIMITS: JSON.stringify({
            ...limits,
            'search.list': { deadlineMillis, maxBodyBytes: body.length, maxOwnerAttempts: 8 },
          }),
        },
        handle: Effect.fnUntraced(function* alternate(channel: StorefrontChannelRequestContext) {
          const { customer } = channel;
          if (customer === undefined) {
            return yield* Effect.die('expected a verified customer');
          }
          for (let index = 0; index < further; index += 1) {
            yield* index % 2 === 0
              ? customer.delegate('commerce-customer-context')
              : channel.delegate('commerce-search');
          }
          return 'served';
        }),
      });
      const list = () =>
        edge.get(shopA, {
          body,
          group: 'search',
          headers: {
            'content-type': 'application/json',
            'ontos-customer-session': 'commerce-portal.session_token=portal-canary-1234567',
          },
        });
      const over = yield* list();
      expect(over.status).toBe(429);
      expect(over.text).toContain('REQUEST_LIMIT_EXCEEDED');
      expect(edge.owners.state.delegations).toBe(8);
      further = 7;
      expect((yield* list()).status).toBe(200);
      expect(edge.owners.state.delegations).toBe(16);
    }),
  );

  it.effect('answers a request that ends within its deadline and times out one that reaches it', () =>
    Effect.gen(function* deadline() {
      let millis = deadlineMillis - 1;
      let started = yield* Deferred.make<boolean>();
      const edge = yield* makeEdge({
        handle: () =>
          Deferred.succeed(started, true).pipe(
            Effect.andThen(Effect.suspend(() => Effect.sleep(millis))),
            Effect.as('served'),
          ),
      });
      const within = yield* Effect.forkChild(edge.get(shopA));
      yield* Deferred.await(started);
      yield* TestClock.adjust(millis);
      expect((yield* Fiber.join(within)).status).toBe(200);

      millis = deadlineMillis + 1;
      started = yield* Deferred.make<boolean>();
      const over = yield* Effect.forkChild(edge.get(shopA));
      yield* Deferred.await(started);
      yield* TestClock.adjust(deadlineMillis);
      const answered = yield* Fiber.join(over);
      expect(answered.status).toBe(504);
      expect(answered.text).toContain('OWNER_SERVICE_TIMEOUT');
    }),
  );
});

describe('Commerce Storefront edge configuration', () => {
  it.effect('fails only the route whose limits are missing and serves every other route', () =>
    Effect.gen(function* isolatedLimits() {
      const edge = yield* makeEdge({ environment: { ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimitsWithout('me.read') } });
      const missing = yield* edge.get(shopA, { group: 'me' });
      expect(missing.status).toBe(503);
      expect(missing.text).toContain('STOREFRONT_CONFIGURATION_UNAVAILABLE');
      expect(edge.owners.state.delegations).toBe(0);
      expect((yield* edge.get(shopA, { group: 'context' })).status).toBe(200);
    }),
  );

  it.effect('reads the deadline of a Product route while another route has no limits', () =>
    finishByOf('products.list', 1000).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        environmentOf({ ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimitsWithout('me.read') }),
      ),
      Effect.map((finishBy) => expect(finishBy).toBe(1000 + (deadlineMillis * 3) / 4)),
    ),
  );

  it.effect('refuses a route whose body limit is above what the server keeps of a body', () =>
    Effect.gen(function* oversizeLimit() {
      const edge = yield* makeEdge({
        environment: {
          ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimitsWithBodyLimit('me.read', CHANGE_BODY_CEILING_BYTES + 1),
        },
      });
      expect((yield* edge.get(shopA, { group: 'me' })).text).toContain('STOREFRONT_CONFIGURATION_UNAVAILABLE');
      const atCeiling = yield* makeEdge({
        environment: { ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimitsWithBodyLimit('me.read', CHANGE_BODY_CEILING_BYTES) },
      });
      // Past the limits, as no customer session was sent.
      expect((yield* atCeiling.get(shopA, { group: 'me' })).text).toContain('CUSTOMER_SESSION_REQUIRED');
    }),
  );

  it.effect('refuses a route whose limits cannot cover its owner calls without touching the others', () =>
    Effect.gen(function* unusableRouteLimits() {
      const edge = yield* makeEdge({
        environment: { ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimitsWithUnusable('me.read') },
      });
      expect((yield* edge.get(shopA, { group: 'me' })).text).toContain('STOREFRONT_CONFIGURATION_UNAVAILABLE');
      expect((yield* edge.get(shopA, { group: 'context' })).status).toBe(200);
    }),
  );

  it.effect.each([
    ['route limits', { ONTOS_STOREFRONT_ROUTE_LIMITS: 'not json' }],
    [
      'route limits entry that holds a nested object',
      { ONTOS_STOREFRONT_ROUTE_LIMITS: '{"me.read":{"deadlineMillis":{"nested":1}}}' },
    ],
    ['Shell URL', { ONTOS_SHELL_GATEWAY_BASE_URL: 'not a url' }],
  ] as const)(
    'answers a missing or unusable %s as the configuration, never as an unavailable authority',
    ([, change]) =>
      Effect.gen(function* missingSetting() {
        const edge = yield* makeEdge({ environment: change });
        const response = yield* edge.get(shopA);
        expect(response.status).toBe(503);
        expect(response.text).toContain('STOREFRONT_CONFIGURATION_UNAVAILABLE');
        expect(response.text).not.toContain('AUTHORIZATION_UNAVAILABLE');
        expect(edge.owners.state.delegations).toBe(0);
      }),
  );
});

describe('Commerce Storefront public reads and the customer session', () => {
  it.effect('serve a request that presents a customer session without looking at it', () =>
    Effect.gen(function* ignoresSession() {
      const edge = yield* makeEdge({
        handle: (channel) => Effect.succeed(channel.customer === undefined ? 'no customer' : 'a customer'),
      });
      const response = yield* edge.get(shopA, {
        headers: { 'ontos-customer-session': 'commerce-portal.session=forged' },
      });
      expect([response.status, response.text]).toEqual([200, JSON.stringify('no customer')]);
      expect(edge.owners.calls.map(([pathname]) => pathname).filter((pathname) => pathname.includes('portal'))).toEqual(
        [],
      );
    }),
  );
});

describe('Commerce Storefront change repeats', () => {
  it.effect('marks the success and the refusal of a repeat of a recorded change as replayed, and nothing else', () =>
    Effect.gen(function* replayed() {
      const outcomes: Handle[] = [
        (channel) => markIdempotentReplay.pipe(Effect.andThen(channel.refuse({ code: 'ACTION_PERMISSION_DENIED' }))),
        () => markIdempotentReplay.pipe(Effect.as('repeated')),
        () => Effect.succeed('first'),
      ];
      const edge = yield* makeEdge({ handle: (channel) => (outcomes.pop() ?? (() => Effect.die('unused')))(channel) });
      expect(yield* edge.get(shopA)).toMatchObject({ replayed: null, status: 200, text: '"first"' });
      expect(yield* edge.get(shopA)).toMatchObject({ replayed: 'true', status: 200, text: '"repeated"' });
      const refused = yield* edge.get(shopA);
      expect(refused).toMatchObject({ replayed: 'true', status: 403 });
      expect(refused.text).toContain('ACTION_PERMISSION_DENIED');
    }),
  );
});

const shellProblem = { detail: 'refused', title: 'refused', type: 'https://ontos.dev/problems/refused' };
const shellThrottle = { ...shellProblem, _tag: 'GatewayRateLimitedProblem', retryAfterSeconds: 17, status: 429 };
const shellOutage = { ...shellProblem, _tag: 'GatewayUnavailableProblem', retryable: true, status: 503 };

const shellRefusal = (status: number, body: Schema.JsonObject, retryAfter: string | null) => {
  const headers = new Headers({ 'content-type': 'application/problem+json' });
  if (retryAfter !== null) {
    headers.set('retry-after', retryAfter);
  }
  return Response.json(body, { headers, status });
};

describe('Commerce Storefront Shell Retry-After', () => {
  it.effect('states the delay of a Shell throttle on its own refusal', () =>
    Effect.gen(function* forwardsDelay() {
      const edge = yield* makeEdge();
      edge.owners.refuse(shellRefusal(429, shellThrottle, '17'));
      const response = yield* edge.get(shopA);
      expect([response.status, response.retryAfter]).toEqual([429, '17']);
      expect(response.text).toContain('REQUEST_LIMIT_EXCEEDED');
    }),
  );

  it.effect('states a delay of at least one second, rounded up', () =>
    Effect.gen(function* roundsUp() {
      const edge = yield* makeEdge();
      edge.owners.refuse(shellRefusal(429, { ...shellThrottle, retryAfterSeconds: 0.2 }, null));
      expect((yield* edge.get(shopA)).retryAfter).toBe('1');
    }),
  );

  it.effect('states none for an outage, which names no delay in its answer', () =>
    Effect.gen(function* noDelay() {
      const edge = yield* makeEdge();
      edge.owners.refuse(shellRefusal(503, shellOutage, '30'));
      const response = yield* edge.get(shopA);
      expect([response.status, response.retryAfter]).toEqual([503, null]);
    }),
  );
});

describe('Commerce Storefront module access class', () => {
  it.effect.each(['read_only', 'deprecated'] as const)(
    'serves a read route and refuses a write route in module state %s, before any owner is asked',
    (moduleState) =>
      Effect.gen(function* accessClass() {
        const reads = yield* makeEdge({ access: 'read', moduleState });
        expect((yield* reads.get(shopA)).status).toBe(200);

        const writes = yield* makeEdge({ access: 'write', moduleState });
        const refused = yield* writes.get(shopA);
        expect(refused.status).toBe(403);
        expect(refused.text).toContain('STOREFRONT_NOT_PERMITTED');
        expect(writes.owners.state.delegations).toBe(0);
      }),
  );

  it.effect('serves a write route while the module is active', () =>
    Effect.gen(function* activeWrite() {
      const edge = yield* makeEdge({ access: 'write' });
      expect((yield* edge.get(shopA)).status).toBe(200);
    }),
  );
});

const requestRecords = (logs: ReturnType<typeof Logger.formatStructured.log>[]) =>
  logs.filter((entry) => 'outcomeCode' in entry.annotations).map(({ annotations }) => annotations);

describe('Commerce Storefront request record', () => {
  const missingTranslation = [{ code: 'PRODUCT_TRANSLATION_MISSING' }];

  it.effect.each([
    ['a Product notice', { notices: missingTranslation }, { noticeCodes: ['PRODUCT_TRANSLATION_MISSING'] }],
    [
      'notices of several list items, each code once',
      { items: [{ notices: [] }, { notices: missingTranslation }, { notices: missingTranslation }] },
      { noticeCodes: ['PRODUCT_TRANSLATION_MISSING'] },
    ],
    ['an unavailable section', { completeness: 'PARTIAL', unavailableSections: ['addresses'] }, {}],
  ] as const)('records an answer with %s as partial, not as a success', ([, answered, stated]) =>
    Effect.gen(function* partial() {
      const edge = yield* makeEdge({ published: () => Effect.succeed(answered) });
      expect((yield* edge.get(shopA)).status).toBe(200);
      const [record] = requestRecords(edge.logs);
      expect(record).toMatchObject({ ...stated, outcomeClass: 'partial', outcomeCode: 'PARTIAL', status: 200 });
      expect(record?.['noticeCodes']).toEqual('noticeCodes' in stated ? stated.noticeCodes : undefined);
    }),
  );

  it.effect.each([
    ['no notice', { items: [{ notices: [] }], notices: [] }],
    ['every section', { completeness: 'FULL' }],
    ['no such facts', 'served'],
  ] as const)('records a complete answer with %s as a success', ([, answered]) =>
    Effect.gen(function* complete() {
      const edge = yield* makeEdge({ published: () => Effect.succeed(answered) });
      expect((yield* edge.get(shopA)).status).toBe(200);
      const [record] = requestRecords(edge.logs);
      expect(record).toMatchObject({ outcomeClass: 'success', outcomeCode: 'SUCCESS' });
      expect(record?.['noticeCodes']).toBeUndefined();
    }),
  );
});

describe('Commerce Storefront edge diagnostics', () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const headers = { traceparent: `00-${traceId}-00f067aa0ba902b7-01`, 'x-correlation-id': 'support-42' };

  it.effect('logs a defect under its correlation and trace identifiers, never what it held', () =>
    Effect.gen(function* tracedDefect() {
      const edge = yield* makeEdge({ handle: () => Effect.die('person-secret'), serverSpan: true });
      expect((yield* edge.get(shopA, { headers })).status).toBe(500);
      expect(edge.logs.map(({ annotations }) => annotations).filter((record) => 'reasons' in record)).toEqual([
        { correlationId: 'support-42', reasons: ['Die'], routeKey: 'context.read', traceId },
      ]);
      expect(JSON.stringify(edge.logs)).not.toContain('person-secret');
    }),
  );

  it.effect('logs a client over its limit under its correlation and trace identifiers', () =>
    Effect.gen(function* tracedLimit() {
      const edge = yield* edgeWithLimit(1, { serverSpan: true });
      const [held] = yield* edge.occupy(shopA, 1);
      expect(yield* edge.get(shopA, { headers })).toMatchObject(saturated);
      expect(edge.logs.map(({ annotations }) => annotations)).toContainEqual({ correlationId: 'support-42', traceId });
      edge.owners.release();
      yield* held ?? Effect.void;
    }),
  );
});

/** The owner capability each probe call stands for: Customer Context's market read, asked after the Registry. */
const marketRead = 'commerce.customer-context.api.market-bootstrap-resolution';
const registryRead = 'commerce.storefront-registry.api.current-storefront-application';

/** A read that asks Customer Context and fails there, as an owner that cannot answer. */
const failsAtCustomerContext = (channel: StorefrontChannelRequestContext) =>
  channel
    .delegate('commerce-customer-context')
    .pipe(Effect.andThen(callStorefrontOwner(channel, Effect.fail({ status: 503 }))));

describe('Commerce Storefront owner record', () => {
  it.effect('names every owner a public read called, and none as failed when it succeeds', () =>
    Effect.gen(function* publicSuccess() {
      const edge = yield* makeEdge({
        published: (channel) => channel.delegate('commerce-customer-context').pipe(Effect.as('served')),
      });
      expect((yield* edge.get(shopA)).status).toBe(200);
      const [record] = requestRecords(edge.logs);
      expect(record).toMatchObject({
        outcomeCode: 'SUCCESS',
        ownersCalled: ['storefront-registry', 'commerce-customer-context'],
      });
      expect(record?.['failedOwner']).toBeUndefined();
    }),
  );

  it.effect('names the owner whose call failed on a public read, with its declared capability', () =>
    Effect.gen(function* ownerFailed() {
      const edge = yield* makeEdge({ published: failsAtCustomerContext });
      expect((yield* edge.get(shopA)).status).toBe(503);
      const [record] = requestRecords(edge.logs);
      expect(record).toMatchObject({
        failedOwner: 'commerce-customer-context',
        outcomeClass: 'owner_unavailable',
        outcomeCode: 'AUTHORIZATION_UNAVAILABLE',
        ownerCapability: marketRead,
        ownersCalled: ['storefront-registry', 'commerce-customer-context'],
      });
    }),
  );

  it.effect('names the first owner when the Shell cannot issue its credential, not the last declared one', () =>
    Effect.gen(function* registryFailed() {
      const edge = yield* makeEdge({ published: failsAtCustomerContext });
      edge.owners.refuse(json(503, { status: 503, title: 'unavailable' }));
      expect((yield* edge.get(shopA)).status).toBe(503);
      const [record] = requestRecords(edge.logs);
      expect(record).toMatchObject({
        failedOwner: 'storefront-registry',
        ownerCapability: registryRead,
        ownersCalled: ['storefront-registry'],
      });
    }),
  );

  it.effect('names Storefront Registry when its own answer ends the request', () =>
    Effect.gen(function* registryAnswered() {
      const edge = yield* makeEdge({ published: failsAtCustomerContext });
      edge.owners.answerRegistry(json(503, { status: 503, title: 'unavailable' }));
      expect((yield* edge.get(shopA)).status).toBe(503);
      const [record] = requestRecords(edge.logs);
      expect(record).toMatchObject({
        failedOwner: 'storefront-registry',
        outcomeClass: 'owner_unavailable',
        ownerCapability: registryRead,
        ownersCalled: ['storefront-registry'],
      });
    }),
  );

  it.effect('names no owner for a refusal the edge decides, but still the owners it had called', () =>
    Effect.gen(function* edgeRefusal() {
      const edge = yield* makeEdge({
        published: (channel) =>
          channel
            .delegate('commerce-customer-context')
            .pipe(Effect.andThen(channel.refuse({ code: 'REQUEST_INVALID' }))),
      });
      expect((yield* edge.get(shopA)).status).toBe(400);
      const [record] = requestRecords(edge.logs);
      expect(record).toMatchObject({
        outcomeCode: 'REQUEST_INVALID',
        ownersCalled: ['storefront-registry', 'commerce-customer-context'],
      });
      expect(record?.['failedOwner']).toBeUndefined();
      expect(record?.['ownerCapability']).toBeUndefined();
    }),
  );
});

describe('Commerce Storefront defect record', () => {
  it.effect('records a thrown defect as the internal problem, with the owners called and none named as failed', () =>
    Effect.gen(function* thrownDefect() {
      const edge = yield* makeEdge({
        published: (channel) =>
          channel
            .delegate('commerce-customer-context')
            .pipe(Effect.andThen(Effect.die(new TypeError('person-secret')))),
      });
      const answered = yield* edge.get(shopA);
      expect(answered.status).toBe(500);
      expect(JSON.parse(answered.text)).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(answered.text).not.toContain('person-secret');
      const [record] = requestRecords(edge.logs);
      expect(record).toMatchObject({
        outcomeClass: 'defect',
        outcomeCode: 'INTERNAL_ERROR',
        ownersCalled: ['storefront-registry', 'commerce-customer-context'],
        routeKey: 'context.read',
        status: 500,
      });
      expect(record?.['failedOwner']).toBeUndefined();
      expect(JSON.stringify(edge.logs)).not.toContain('person-secret');
    }),
  );
});

describe('Commerce Storefront request log', () => {
  it.effect('leaves the concrete URL path out of the platform log: the request record names the route key', () =>
    Effect.gen(function* routeKeyOnly() {
      const edge = yield* makeEdge({ serverSpan: true });
      expect((yield* edge.get(shopA)).status).toBe(200);
      expect(JSON.stringify(edge.logs)).not.toContain('http.url');
      expect(requestRecords(edge.logs)).toMatchObject([{ routeKey: 'context.read' }]);
    }),
  );

  it.effect('leaves it out of the platform log of a refused request too', () =>
    Effect.gen(function* refusedRoute() {
      const edge = yield* makeEdge({ serverSpan: true });
      expect((yield* edge.get(shopA, { token: 'not-a-token' })).status).toBe(401);
      expect(JSON.stringify(edge.logs)).not.toContain('http.url');
    }),
  );
});

/** The platform's own server span: opened before any edge code runs, and the only span the edge does not name. */
const isPlatformSpan = ({ kind, name }: Tracer.NativeSpan) =>
  kind === 'server' && name !== 'StorefrontChannelBoundary.request';
const describeSpans = (selected: readonly Tracer.NativeSpan[]) =>
  selected.map(({ attributes, kind, name }) => ({ attributes: Object.fromEntries(attributes), kind, name }));

/** The runtime of the edge as deployed, with every span it opens and the metric registry it writes in view. */
const makeObservedRuntime = Effect.fnUntraced(function* makeObservedRuntime() {
  const { hostLive, owners, token } = yield* makeWorld();
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Layer.succeed(
    Tracer.Tracer,
    Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    }),
  );
  const runtime = makeCommerceStorefrontApiApiRuntime(Layer.mergeAll(hostLive, tracer));
  const web = yield* Effect.acquireRelease(
    Effect.promise(
      async () =>
        await createEffectBffTestHandler({
          module: {
            default: defineEffectBff({
              ...runtime,
              layer: runtime.layer.pipe(
                Layer.provideMerge(ConfigProvider.layer(environmentOf({}))),
                Layer.provideMerge(owners.transport),
                Layer.provideMerge(tracer),
              ),
            }),
          },
          prefix: '/commerce-storefront-api-api',
        }),
    ),
    (resource) => Effect.promise(async () => await resource.dispose()),
  );
  const bearer = yield* token(shopA);
  const send = (path: string, headers: Readonly<Record<string, string>> = {}) =>
    Effect.promise(
      async () =>
        await web.handler(
          new Request(`https://edge.example.test/commerce-storefront-api-api/storefront/v1${path}`, {
            headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', ...headers },
          }),
        ),
    );
  /**
   * What a trace or metric exporter would read of the process so far, without the platform's server span, whose URL
   * attributes a host tracer receives (see `platformSpanUrlHolders`).
   */
  const surface = Effect.gen(function* telemetrySurface() {
    const metrics = (yield* Metric.snapshot).map(({ attributes, id, state }) => ({ attributes, id, state }));
    return JSON.stringify({ metrics, spans: describeSpans(spans.filter((span) => !isPlatformSpan(span))) });
  });
  /** The platform's server spans, each with its attributes in one string, to be scanned on its own. */
  const platformSpans = () => describeSpans(spans.filter(isPlatformSpan));
  return { bearer, platformSpans, send, spans, surface };
});

describe('Commerce Storefront telemetry surface', () => {
  const profileId = '11111111-1111-4111-8111-111111111111';
  const counterpartyId = '22222222-2222-4222-8222-222222222222';
  const customerSession = 'commerce-portal.session_token=session-secret-value';
  const apiKey = 'ontos-api-key-secret-value';

  it.live(
    'names the route template on its server span and keeps every secret and path identifier out of its spans and metrics',
    () =>
      Effect.gen(function* serverSpan() {
        const observed = yield* makeObservedRuntime();
        const secrets = new Map([
          [observed.bearer, 'access token'],
          [observed.bearer.split('.')[2] ?? '', 'access token signature'],
          [customerSession, 'customer session'],
          [apiKey, 'api key'],
        ]);
        const identifiers = new Map([
          [profileId, 'profile id'],
          [counterpartyId, 'Counterparty id'],
        ]);
        const headers = { 'ontos-customer-session': customerSession, 'x-api-key': apiKey };
        for (const path of [`/retail-profiles/${profileId}`, `/counterparties/${counterpartyId}/access-grants`]) {
          // The answer is whatever the unreachable owners allow; the telemetry of every outcome is what is scanned.
          expect((yield* observed.send(path, headers)).status, path).toBeGreaterThanOrEqual(400);
        }
        const surface = yield* observed.surface;
        expect(surface).toContain('ontos_storefront_requests_total');
        expect(surface).toContain('retail-profile.read');
        expect(leaksOfTelemetry(secrets, identifiers, surface)).toEqual([]);
        // The boundary's own server span names the route template and carries no URL attribute.
        const serverSpans = observed.spans.filter(
          ({ kind, name }) => kind === 'server' && name === 'StorefrontChannelBoundary.request',
        );
        expect(serverSpans.length).toBeGreaterThanOrEqual(2);
        for (const { attributes } of serverSpans) {
          expect([...attributes.keys()].filter((key) => key.startsWith('url.'))).toEqual([]);
        }
        // The platform's server span is opened before any edge code runs and, for a host tracer, receives the URL
        // path. Credentials never reach it, and a path identifier appears nowhere on it but in its `url.*` attributes.
        expect(observed.platformSpans().length).toBeGreaterThanOrEqual(2);
        for (const { attributes } of observed.platformSpans()) {
          for (const [key, value] of Object.entries(attributes)) {
            const text = JSON.stringify(value);
            expect(leaksOfTelemetry(secrets, new Map(), text), key).toEqual([]);
            if (!key.startsWith('url.')) {
              expect(leaksOfTelemetry(new Map(), identifiers, text), key).toEqual([]);
            }
          }
        }
        expect(serverSpans.map(({ attributes }) => attributes.get('http.route'))).toContain(
          '/storefront/v1/retail-profiles/:profileId',
        );
      }),
  );

  it.live('proves the scan: a platform span without the redaction carries the path identifier', () =>
    Effect.gen(function* negativeControl() {
      const spans: Tracer.NativeSpan[] = [];
      const probe = HttpRouter.add('GET', '/retail-profiles/:profileId', Effect.succeed(HttpServerResponse.empty()));
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            Layer.mergeAll(
              probe,
              Layer.succeed(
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
            { disableLogger: true },
          ),
        ),
        (resource) => Effect.promise(async () => await resource.dispose()),
      );
      yield* Effect.promise(
        async () =>
          await app.handler(new Request(`https://edge.invalid/retail-profiles/${profileId}`), Context.empty()),
      );
      const surface = JSON.stringify(spans.map(({ attributes }) => Object.fromEntries(attributes)));
      expect(leaksOfTelemetry(new Map(), new Map([[profileId, 'profile id']]), surface)).toEqual([
        'profile id in the telemetry',
      ]);
    }),
  );
});

/** What an owner's declared problem states; the delay is the owner's own, and not every answer states a usable one. */
interface OwnerProblem {
  readonly retryAfterSeconds?: number | string;
  readonly status: number;
}

/** A public read whose owner answers with the typed problem the owner declared. */
const ownerAnswers = (problem: OwnerProblem) =>
  makeEdge({
    published: (channel) => callStorefrontOwner(channel, Effect.fail(problem), mapAssortmentReadFailure),
  });

describe('Commerce Storefront owner Retry-After', () => {
  it.effect('states the delay of an owner rate limit on the refusal', () =>
    Effect.gen(function* statesDelay() {
      const edge = yield* ownerAnswers({ retryAfterSeconds: 17, status: 429 });
      const response = yield* edge.get(shopA);
      expect([response.status, response.retryAfter]).toEqual([429, '17']);
      expect(response.text).toContain('REQUEST_LIMIT_EXCEEDED');
    }),
  );

  it.effect('states a delay of at least one second, rounded up', () =>
    Effect.gen(function* roundsUp() {
      const edge = yield* ownerAnswers({ retryAfterSeconds: 0.2, status: 429 });
      expect((yield* edge.get(shopA)).retryAfter).toBe('1');
    }),
  );

  it.effect('states the delay of an owner outage that the answer marks retryable', () =>
    Effect.gen(function* outageDelay() {
      const edge = yield* ownerAnswers({ retryAfterSeconds: 30, status: 503 });
      const response = yield* edge.get(shopA);
      expect([response.status, response.retryAfter]).toEqual([503, '30']);
      expect(response.text).toContain('ASSORTMENT_VERIFICATION_UNAVAILABLE');
    }),
  );

  it.effect.each([
    ['states none', { status: 429 }],
    ['is not a number', { retryAfterSeconds: '17', status: 429 }],
    ['is negative', { retryAfterSeconds: -5, status: 429 }],
    ['is not finite', { retryAfterSeconds: Number.POSITIVE_INFINITY, status: 429 }],
  ] as const)('states no delay when the owner %s', ([, problem]) =>
    Effect.gen(function* noDelay() {
      const edge = yield* ownerAnswers(problem);
      const response = yield* edge.get(shopA);
      expect([response.status, response.retryAfter]).toEqual([429, null]);
    }),
  );

  it.effect('states none for an owner answer that is neither a limit nor a retryable outage', () =>
    Effect.gen(function* notALimit() {
      const edge = yield* ownerAnswers({ retryAfterSeconds: 30, status: 403 });
      expect((yield* edge.get(shopA)).retryAfter).toBeNull();
    }),
  );

  it.effect('does not carry the delay of one request to the next', () =>
    Effect.gen(function* perRequest() {
      const edge = yield* ownerAnswers({ retryAfterSeconds: 9, status: 429 });
      expect((yield* edge.get(shopA)).retryAfter).toBe('9');
      expect((yield* edge.get(shopB)).retryAfter).toBe('9');
    }),
  );
});

describe('Commerce Storefront owner Action rate limit', () => {
  it.effect('answers ACTION_RATE_LIMITED with the owner retry marker, whichever Action it limits', () =>
    Effect.sync(() => {
      for (const tag of [
        'AddSavedAddressActionRateLimitedProblem',
        'GrantCounterpartyCommerceAccessActionRateLimitedProblem',
      ]) {
        expect(
          mapOwnerChangeFailure({ _tag: tag, code: 'rate', retryable: true, retryAfterSeconds: 5, status: 429 }),
        ).toEqual({
          code: 'ACTION_RATE_LIMITED',
          retryable: true,
          retryAfterSeconds: 5,
        });
      }
    }),
  );
});

const registryReads = (calls: readonly (readonly [string, Headers])[]) =>
  calls.filter(([pathname]) => pathname.endsWith('/reads/current-storefront-application')).length;

/** Waits, in real time, for work the edge does after it answered. */
const eventually = Effect.fnUntraced(function* eventually(done: () => boolean) {
  for (let turn = 0; turn < 200 && !done(); turn += 1) {
    yield* TestClock.withLive(Effect.sleep(1));
  }
  expect(done()).toBe(true);
});

describe('Commerce Storefront Guest search shares', () => {
  const guestSearch = { body: '{}', group: 'search' } as const;

  it.effect('makes only a cold search wait for Shell and Registry, and renews off the request in its own record', () =>
    Effect.gen(function* missPathWork() {
      const edge = yield* makeEdge();
      const work = () => [edge.stateReads.length, edge.owners.state.delegations, registryReads(edge.owners.calls)];
      const records = () => requestRecords(edge.logs);

      // A cold miss is one module state read, one Shell exchange and one Registry read, made by the request itself.
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      expect(work()).toEqual([1, 1, 1]);
      expect(records()[0]).toMatchObject({ ownersCalled: ['storefront-registry'] });

      // The first half of the five seconds asks nothing.
      yield* TestClock.adjust(2000);
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      expect(work()).toEqual([1, 1, 1]);

      // In the second half a search starts the renewal and is answered without it; the renewal carries the answer
      // past the end of the one it replaced, so nobody waits there either, and no record names a Registry it did not
      // wait for.
      yield* TestClock.adjust(1000);
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      yield* eventually(() => registryReads(edge.owners.calls) === 2);
      yield* TestClock.adjust(2400);
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      expect(work()).toEqual([2, 2, 2]);

      // A renewal waiting at Shell holds up no search, and the next search starts no second one.
      edge.owners.hold();
      yield* TestClock.adjust(600);
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      yield* edge.owners.waitingFor(1);
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      expect(work()).toEqual([3, 3, 2]);
      expect(
        records()
          .slice(1)
          .map((record) => record['ownersCalled']),
      ).toEqual(Array.from({ length: 5 }));

      // Renewals that meet an outage keep the held answer to its end (five seconds after the last ask) and no longer.
      const outages = () =>
        edge.logs.filter(({ annotations, level }) => level === 'WARN' && !('outcomeCode' in annotations)).length;
      edge.owners.release();
      yield* eventually(() => outages() === 1);
      edge.owners.refuse(json(503, { status: 503, title: 'unavailable' }));
      yield* TestClock.adjust(1900);
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      yield* eventually(() => outages() === 2);
      yield* TestClock.adjust(100);
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(503);
      expect(records().at(-1)).toMatchObject({
        failedOwner: 'storefront-registry',
        ownersCalled: ['storefront-registry'],
      });
      expect(registryReads(edge.owners.calls)).toBe(2);
    }),
  );

  it.effect('renews under a correlation of its own, and gives a renewal up at the end of the answer it renews', () =>
    Effect.gen(function* renewalOwnWork() {
      const edge = yield* makeEdge();
      const records = () => requestRecords(edge.logs);
      const outages = () =>
        edge.logs.filter(({ annotations, level }) => level === 'WARN' && !('outcomeCode' in annotations)).length;
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      const cold = edge.owners.calls.length;

      // The search that starts the renewal is answered while the renewal waits at Shell, which it asks under a
      // correlation no search has.
      edge.owners.hold();
      yield* TestClock.adjust(3000);
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      yield* edge.owners.waitingFor(1);
      const searches = new Set(records().map((record) => record['correlationId']));
      expect(searches.size).toBe(2);
      const renewalCorrelation = edge.owners.calls[cold]?.[1].get('x-correlation-id');
      expect(renewalCorrelation).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
      expect(searches.has(renewalCorrelation)).toBe(false);

      // Shell is still silent at the end of the held answer: the renewal gives up there as an outage, and the next
      // search asks for itself instead of waiting on it.
      edge.owners.stopHolding();
      yield* TestClock.adjust(2000);
      yield* eventually(() => outages() === 1);
      expect((yield* edge.get(shopA, guestSearch)).status).toBe(200);
      expect([edge.owners.state.delegations, registryReads(edge.owners.calls)]).toEqual([3, 2]);
      expect(records().at(-1)).toMatchObject({ ownersCalled: ['storefront-registry'] });
    }),
  );
});

const budgetLimits = { perResponse: 8, total: 12 };
const fetchOf =
  (body: string, headers: HeadersInit = {}): typeof globalThis.fetch =>
  async () =>
    new Response(body, { headers });
const fetchResponse = (transport: typeof globalThis.fetch | Effect.Effect<typeof globalThis.fetch>) =>
  Effect.gen(function* receiveResponse() {
    const fetch = Effect.isEffect(transport) ? yield* transport : transport;
    return yield* Effect.tryPromise({
      catch: (cause) => new Cause.UnknownError(cause),
      try: () => fetch('https://owner.example.test'),
    }).pipe(Effect.timeout('1 second'));
  });
const readResponse = (response: Response) =>
  Effect.tryPromise({ catch: (cause) => new Cause.UnknownError(cause), try: () => response.text() }).pipe(
    Effect.timeout('1 second'),
  );

describe('ADR-0041 owner response byte budgets', () => {
  it.effect('keeps bytes, status and headers within the exact limit', () =>
    Effect.gen(function* exactLimit() {
      const response = yield* fetchResponse(
        boundedOwnerFetch(
          async () => new Response('12345678', { headers: { 'x-owner': 'kept' }, status: 422 }),
          budgetLimits,
        ),
      );
      expect(response.status).toBe(422);
      expect(response.headers.get('x-owner')).toBe('kept');
      expect(yield* readResponse(response)).toBe('12345678');
    }),
  );

  it.effect('counts UTF-8 bytes despite a smaller Content-Length', () =>
    Effect.gen(function* utf8Limit() {
      const response = yield* fetchResponse(
        boundedOwnerFetch(fetchOf('č'.repeat(5), { 'content-length': '1' }), budgetLimits),
      );
      expect(Result.isFailure(yield* Effect.result(readResponse(response)))).toBe(true);
    }),
  );

  it.effect('shares the total across concurrent owner responses', () =>
    Effect.gen(function* totalLimit() {
      const fetch = yield* boundedOwnerFetch(fetchOf('1234567'), budgetLimits);
      const responses = yield* Effect.all([fetchResponse(fetch), fetchResponse(fetch)], { concurrency: 2 });
      const results = yield* Effect.all(
        responses.map((response) => Effect.result(readResponse(response))),
        { concurrency: 2 },
      );
      expect(results.filter(Result.isFailure)).toHaveLength(1);
      expect(results.filter(Result.isSuccess)).toHaveLength(1);
    }),
  );

  it.effect('isolates budgets between storefront requests', () =>
    Effect.gen(function* isolatedBudgets() {
      const fetches = [
        boundedOwnerFetch(fetchOf('12345678'), budgetLimits),
        boundedOwnerFetch(fetchOf('12345678'), budgetLimits),
      ];
      const responses = yield* Effect.all(fetches.map(fetchResponse), { concurrency: 2 });
      expect(yield* Effect.all(responses.map(readResponse), { concurrency: 2 })).toEqual(['12345678', '12345678']);
    }),
  );

  it.effect('cancels the owner stream as soon as the byte limit is exceeded', () =>
    Effect.gen(function* cancelOversized() {
      const cancelled = Promise.withResolvers<boolean>();
      let pulls = 0;
      const source = new ReadableStream<Uint8Array>({
        cancel: () => cancelled.resolve(true),
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(4));
        },
      });
      const response = yield* fetchResponse(boundedOwnerFetch(async () => new Response(source), budgetLimits));
      expect(Result.isFailure(yield* Effect.result(readResponse(response)))).toBe(true);
      yield* Effect.promise(() => cancelled.promise).pipe(Effect.timeout('1 second'));
      expect(pulls).toBeLessThanOrEqual(5);
    }),
  );

  it.effect('propagates consumer cancellation to the owner', () =>
    Effect.gen(function* cancelConsumer() {
      const cancelled = Promise.withResolvers<boolean>();
      const source = new ReadableStream<Uint8Array>({ cancel: () => cancelled.resolve(true) });
      const response = yield* fetchResponse(boundedOwnerFetch(async () => new Response(source), budgetLimits));
      yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve());
      yield* Effect.promise(() => cancelled.promise).pipe(Effect.timeout('1 second'));
    }),
  );

  it.effect('preserves an empty owner response', () =>
    Effect.gen(function* emptyOwner() {
      const response = yield* fetchResponse(
        boundedOwnerFetch(async () => new Response(null, { status: 204 }), budgetLimits),
      );
      expect(response.status).toBe(204);
      expect(response.body).toBeNull();
    }),
  );
});

it.effect('refuses an oversized composed representation before publishing any success bytes', () =>
  Effect.gen(function* boundedResult() {
    const edge = yield* makeEdge({
      published: () => Effect.succeed({ value: 'x'.repeat(STOREFRONT_RESPONSE_BYTES) }),
    });
    const result = yield* edge.get(shopA);
    expect(result.status).toBe(503);
    expect(result.text).toContain('AUTHORIZATION_UNAVAILABLE');
    expect(result.text.length).toBeLessThan(1024);
    expect(result.text).not.toContain('xxxx');
  }),
);

it.effect('maps an oversized owner response to an existing typed refusal at the HTTP boundary', () =>
  Effect.gen(function* oversizedOwner() {
    const edge = yield* makeEdge();
    edge.owners.answerRegistry(Response.json({ padding: 'x'.repeat(STOREFRONT_RESPONSE_BYTES) }));
    const result = yield* edge.get(shopA);
    expect(result.status).toBe(503);
    expect(result.text).toContain('AUTHORIZATION_UNAVAILABLE');
    expect(result.text.length).toBeLessThan(1024);
    expect(result.text).not.toContain('xxxx');
  }),
);

it.each(readStorefrontEndpoints(StorefrontApi).endpoints)(
  'declares the operational response-limit failure of $operationId',
  ({ annotations, operationId }) => {
    const route = Struct.keys(channelRoutes).find((key) => key === operationId);
    expect(route).toBeDefined();
    if (route !== undefined) {
      expect(annotations.errorCodes).toContain(oversizedResponseCause(route).code);
    }
  },
);
