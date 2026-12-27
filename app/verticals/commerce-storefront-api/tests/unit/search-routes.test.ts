import { pricingLeaseEnd } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { makeCatalogSearchPricingWire } from '@app/catalog-selection-contracts/testing/catalog-search-pricing';
import { GuestPreviewForbiddenProblemSchema } from '@app/commerce-search-contracts/guest-preview';
import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { SearchChannelApi } from '@app/commerce-storefront-api-contracts/search';
import {
  StorefrontProductSearchDomainPolicyProblemSchema,
  StorefrontProductSearchForbiddenProblemSchema,
  StorefrontProductSearchInvalidProblemSchema,
  StorefrontProductSearchUnavailableProblemSchema,
} from '@app/commerce-search-contracts/storefront-product-search';
import {
  StorefrontSearchSuggestionsDomainPolicyProblemSchema,
  StorefrontSearchSuggestionsForbiddenProblemSchema,
  StorefrontSearchSuggestionsInvalidProblemSchema,
  StorefrontSearchSuggestionsUnavailableProblemSchema,
} from '@app/commerce-search-contracts/storefront-search-suggestions';
import {
  StorefrontSearchDomainPolicyProblemSchema,
  StorefrontSearchForbiddenProblemSchema,
  StorefrontSearchInvalidProblemSchema,
  StorefrontSearchUnavailableProblemSchema,
} from '@app/commerce-search-contracts/storefront-search';
import { ModuleStateGateLive, TenantModuleStateService } from '@app/core-runtime';
import {
  CurrentPricingAlternativesForbiddenProblemSchema,
  CurrentPricingAlternativesUnavailableProblemSchema,
} from '@app/pricing-contracts/current-pricing-alternatives';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, STOREFRONT_ACCESS_TOKEN_USE } from '@app/shared-contracts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import {
  Cause,
  Clock,
  ConfigProvider,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Predicate,
  Redacted,
  Schema,
  Struct,
  Tracer,
} from 'effect';
import { TestClock } from 'effect/testing';
import { assert, describe, expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpRouter, HttpServer } from 'effect/http';
import { HttpApi, HttpApiBuilder } from 'effect/http-api';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { ChannelClientSlotsLive } from '../../api/ingress/channel-concurrency.ts';
import { SearchReadSharesLive } from '../../api/ingress/search-read-shares.ts';
import {
  channelOutboundTransport,
  publicRead,
  storefrontChannelBoundaryLive,
} from '../../api/ingress/channel-gateway.ts';
import { channelRouteOwnerAttempts, channelRoutePath, channelRoutes } from '../../api/ingress/channel-routes.ts';
import {
  answerSearchFull,
  answerSearchList,
  answerSearchPreview,
  answerSearchSuggestions,
  productSearchQuestion,
  searchChannelEntrypoint,
} from '../../api/ingress/search-ingress.ts';
import { PRICING_ANSWER_RESERVE_MILLIS } from '../../api/ingress/retail-pricing-alternatives.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { failedRead, isFailedRead, pricingOutageScenario } from './search-pricing-outage.ts';
import type { ListingRead } from './search-pricing-outage.ts';
import { portalSession } from './storefront-wire-edge.ts';

/** The default group order: what every storefront without an explicit order answers. */
const groupOrder = ['PRODUCTS', 'CATEGORIES', 'CONTENT'] as const;

/** What Search states of every listing: the storefront's price policy and the orders it offers this question. */
const searchOffer = { metricScope: 'MATCHING_SELECTIONS', sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'] };
/** A priced Retail question is also offered both price orders. */
const pricedOffer = { ...searchOffer, sorts: [...searchOffer.sorts, 'PRICE_ASC', 'PRICE_DESC'] };

/*
 * The three Commerce Search questions behind the whole edge boundary over HTTP: a signed storefront token, the
 * required route limits, Registry, Portal, Customer Context and Search behind one recording transport. The API is the
 * mounted search group of the Storefront API definition, with the edge API's strict decoding and the published
 * handlers, at its published paths.
 */

const issuer = 'https://shell.example.test';
const shellBaseUrl = `${issuer}/shell-super-app-api`;
const frozenMillis = 1_700_000_000_000;
const maxBodyBytes = 1024;
const locale = 'cs-CZ';
const tenantId = '50000000-0000-4000-8000-000000000001';
const foreignTenant = '50000000-0000-4000-8000-000000000002';
const productId = '10000000-0000-4000-8000-000000000001';
const variantId = '10000000-0000-4000-8000-000000000002';
const brandId = '10000000-0000-4000-8000-000000000003';
const secondProductId = '10000000-0000-4000-8000-000000000004';
const secondVariantId = '10000000-0000-4000-8000-000000000005';
const thirdVariantId = '10000000-0000-4000-8000-000000000006';
const packageId = '10000000-0000-4000-8000-000000000007';
const attributeId = '10000000-0000-4000-8000-000000000008';
const unitId = '10000000-0000-4000-8000-000000000009';
const otherUnitId = '10000000-0000-4000-8000-00000000000a';
const valueId = '10000000-0000-4000-8000-00000000000b';
const categoryId = '10000000-0000-4000-8000-00000000000c';
const contentId = '10000000-0000-4000-8000-00000000000d';
/** A synthetic question that is also a well-formed correlation id, so only the route's policy can refuse it. */
const canary = 'canary-query-7f3a9c41';
const searchAudience = 'commerce-search';
const customerAudience = 'commerce-customer-context';
const retail = { marketId: 'market-cz', retailProfileId: '80000000-0000-4000-8000-000000000001' };
const sessionCookie = 'commerce-portal.session_token=portal-canary-1234567';
const discoveryProof = 'ccc:discovery:v1:0123456789abcdef.0123456789abcdef01234567';
const continuationProof = 'ccc:discovery:v1:9876543210abcdef.9876543210abcdef01234567';
const issued = { discoveryProof, expiresAt: new Date(frozenMillis + 30_000).toISOString(), outcome: 'ISSUED' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** The mounted search group, strict as the edge's own API: an undeclared member is refused, never dropped. */
const searchApi = HttpApi.make('SearchRoutes')
  .addHttpApi(SearchChannelApi)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' });

const searchRouteKeys = ['search.list', 'search.full', 'search.suggestions'] as const;
type SearchRouteKey = (typeof searchRouteKeys)[number];
const deadlineFor = (routeKey: keyof typeof channelRoutes) => {
  if (routeKey === 'search.full') {
    return 4000;
  }
  return routeKey === 'search.suggestions' ? 1200 : 5000;
};

/** The Commerce Search capability a route declares, the one a failed Search call is recorded under. */
const searchCapabilityOf = (routeKey: SearchRouteKey) =>
  channelRoutes[routeKey].ownerCalls.find((operation) => operation.startsWith('commerce.search.api.')) ?? '';

const routeLimits = (listingAttempts: number, listingDeadline: number) =>
  JSON.stringify(
    Object.fromEntries(
      Struct.keys(channelRoutes).map((routeKey) => {
        const maxOwnerAttempts = routeKey === 'search.list' ? listingAttempts : channelRouteOwnerAttempts(routeKey);
        return [
          routeKey,
          {
            deadlineMillis: routeKey === 'search.list' ? listingDeadline : deadlineFor(routeKey),
            maxBodyBytes,
            maxOwnerAttempts,
          },
        ];
      }),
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
  readonly kind: 'exchange' | 'read' | 'proof' | 'registry' | 'search' | 'session';
  readonly signal: AbortSignal;
  readonly url: string;
}

/** One HTTP answer of Commerce Search, or a connection that fails before any answer. */
type SearchAnswer =
  | { readonly body: Schema.JsonObject; readonly headers?: Readonly<Record<string, string>>; readonly status: number }
  | 'network failure';

/** Scripted owner answers, changed before sending a request. */
interface OwnerAnswers {
  /** Shell's declared problem for the customer exchange of this audience. */
  exchangeProblem?: {
    /** Only the storefront workload's exchange of the audience, never the customer's. */
    readonly actor?: 'workload';
    readonly audience: string;
    readonly body: Schema.JsonObject;
    readonly status: number;
  };
  failedExchange?: string;
  /** Listing reads held after they reached their owner, by their step (`listingSteps`). */
  gates?: ReadonlyMap<number, Gate>;
  listingReads?: ListingRead[];
  /** Completed when a listing read that never answers has been sent. */
  noAnswer?: Deferred.Deferred<boolean>;
  proof: Schema.JsonObject | 'network failure';
  /** Customer Context's answer for the selection the proof request names, when it depends on it. */
  proofFor?: (body: string) => Schema.JsonObject;
  registry: 'CURRENT' | 'NOT_CURRENT';
  renewalPause?: Gate;
  search: SearchAnswer;
  /** Search's answer for the question it was asked, when it depends on the audience the question names. */
  searchFor?: (body: string) => SearchAnswer;
  session: 'authenticated' | 'anonymous' | 'network failure';
  stalledPricingGrant?: Deferred.Deferred<boolean>;
  wrongRelease?: string;
}

const searchAnswer = (body: Schema.JsonObject): SearchAnswer => ({ body, status: 200 });

/** An HTTP 429 of Search's endpoint or ingress, which no published Search contract declares. */
const limited = (headers: Readonly<Record<string, string>>): SearchAnswer => ({
  body: { detail: 'Too many requests', status: 429, title: 'Too Many Requests', type: 'about:blank' },
  headers,
  status: 429,
});

const decodeExchange = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ audience: Schema.String })));

/**
 * The owner reads of a priced and stocked listing, as `listingReads` scripts them. Reads that run side by side reach
 * their owners in no stated order, so each takes the script of its own path.
 */
const listingSteps = [
  'issue-storefront-discovery-proof',
  'storefront-product-search',
  'storefront-purchasing-context',
  'customer-purchasing-context',
  'current-pricing-alternatives',
  'issue-storefront-discovery-proof',
  'storefront-product-search',
  'current-availability-set',
] as const;
const readNameOf = (url: string) => new URL(url).pathname.split('/reads/')[1];
const scriptedStep = (calls: readonly Outbound[], url: string) => {
  const name = readNameOf(url);
  const asked = calls.filter((call) => call.kind === 'read' && readNameOf(call.url) === name).length;
  return listingSteps.flatMap((step, index) => (step === name ? [index] : []))[asked] ?? -1;
};

interface Gate {
  readonly reached: Deferred.Deferred<boolean>;
  readonly resume: PromiseWithResolvers<boolean>;
}
/** Tells that a call reached its owner; the call is then held until the gate resumes. */
const reachGate = (gate: Gate | undefined) => {
  if (gate !== undefined) {
    Deferred.doneUnsafe(gate.reached, Exit.succeed(true));
  }
  return gate?.resume.promise;
};

/** One scripted listing read: its JSON, a declared problem, a transport failure, or no answer until abandoned. */
const listingAnswer = (
  answer: ListingRead | undefined,
  request: Request,
  body: string,
  noAnswer: Deferred.Deferred<boolean> | undefined,
) => {
  if (!isFailedRead(answer)) {
    return answer === undefined ? new Response(null, { status: 404 }) : json(200, answer);
  }
  if (answer.answer === 'network failure') {
    throw new TypeError(`connection reset: ${body}`);
  }
  if (answer.answer !== 'no answer') {
    return json(answer.answer.status, answer.answer.body);
  }
  if (noAnswer !== undefined) {
    Deferred.doneUnsafe(noAnswer, Exit.succeed(true));
  }
  const { promise, reject } = Promise.withResolvers<Response>();
  request.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  return promise;
};

/** All upstreams behind one transport that records every outbound call. */
const makeOwners = (compositionRevision: string, issuedMillis: number) => {
  const calls: Outbound[] = [];
  const pauses: { reached: Deferred.Deferred<boolean>; resume: PromiseWithResolvers<boolean> }[] = [];
  const answers: OwnerAnswers = {
    proof: issued,
    registry: 'CURRENT',
    search: searchAnswer({ state: 'empty_query' }),
    session: 'authenticated',
  };
  const grantToken = (audience: string, pathname: string) => {
    if (answers.listingReads !== undefined && audience !== 'storefront-registry') {
      return `grant-${calls.length}`;
    }
    return pathname.endsWith('/auth/identity/external/gateway-context') ? 'customer' : 'delegated';
  };
  const proofAnswerOf = (body: string, scripted: Schema.JsonObject) => answers.proofFor?.(body) ?? scripted;
  const searchAnswerOf = (body: string) => answers.searchFor?.(body) ?? answers.search;
  const stalledGrant = (audience: string) => (audience === 'pricing' ? answers.stalledPricingGrant : undefined);
  const exchangeProblemOf = (audience: string, pathname: string) => {
    const problem = answers.exchangeProblem;
    return problem?.audience === audience &&
      (problem.actor === undefined || pathname.endsWith('/auth/delegated/gateway-context'))
      ? problem
      : undefined;
  };
  const pauseFor = (pathname: string, body: string) =>
    answers.renewalPause !== undefined &&
    pathname.startsWith('/commerce-search-api/') &&
    body.includes(continuationProof)
      ? answers.renewalPause
      : pauses.shift();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = await request.text();
    const sent = { body, headers: [...request.headers.entries()], signal: request.signal, url: request.url };
    const { pathname } = new URL(request.url);
    await reachGate(pauseFor(pathname, body));
    if (pathname.endsWith('/api/portal-auth/get-session')) {
      calls.push({ ...sent, kind: 'session' });
      if (answers.session === 'network failure') {
        throw new TypeError(`portal ${request.headers.get('cookie')}`);
      }
      return json(
        200,
        answers.session === 'authenticated'
          ? { session: portalSession, state: 'authenticated' }
          : { state: 'anonymous' },
      );
    }
    if (pathname.endsWith('/gateway-context')) {
      const { audience } = decodeExchange(body);
      calls.push({ ...sent, audience, kind: 'exchange' });
      const stall = stalledGrant(audience);
      if (stall !== undefined) {
        return await listingAnswer(failedRead('no answer'), request, body, stall);
      }
      if (answers.failedExchange === audience) {
        throw new TypeError(`gateway ${body}`);
      }
      const problem = exchangeProblemOf(audience, pathname);
      if (problem !== undefined) {
        return json(problem.status, problem.body);
      }
      return json(200, {
        apiBaseUrl: `/${audience}-api`,
        compositionRevision: answers.wrongRelease === audience ? 'a'.repeat(64) : compositionRevision,
        expiresAt: Math.floor(issuedMillis / 1000) + 60,
        token: grantToken(audience, pathname),
      });
    }
    if (
      answers.listingReads !== undefined &&
      pathname.includes('/reads/') &&
      !pathname.startsWith('/storefront-registry-api/')
    ) {
      const step = scriptedStep(calls, request.url);
      calls.push({ ...sent, kind: 'read' });
      await reachGate(answers.gates?.get(step));
      return await listingAnswer(answers.listingReads[step], request, body, answers.noAnswer);
    }
    if (pathname === '/commerce-customer-context-api/reads/issue-storefront-discovery-proof') {
      calls.push({ ...sent, kind: 'proof' });
      if (answers.proof === 'network failure') {
        throw new TypeError(`${discoveryProof} ${body}`);
      }
      return json(200, proofAnswerOf(body, answers.proof));
    }
    if (pathname === '/commerce-customer-context-api/reads/storefront-purchasing-context') {
      calls.push({ ...sent, kind: 'read' });
      return new Response(null, { status: 404 });
    }
    if (request.url.startsWith(`${issuer}/storefront-registry-api/`)) {
      calls.push({ ...sent, kind: 'registry' });
      const asked = Schema.decodeUnknownSync(CurrentStorefrontApplicationRequestSchema)(JSON.parse(body));
      return answers.registry === 'CURRENT'
        ? json(200, {
            ...asked,
            allowedChannels: ['B2C', 'B2B'],
            allowedOrigins: [],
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
    const search = searchAnswerOf(body);
    if (search === 'network failure') {
      throw new TypeError(`connection reset: ${body}`);
    }
    return Response.json(search.body, {
      headers: {
        'content-type': search.status < 400 ? 'application/json' : 'application/problem+json',
        ...search.headers,
      },
      status: search.status,
    });
  };
  return { answers, calls, compositionRevision, pauses, transport: Layer.succeed(FetchHttpClient.Fetch, fetch) };
};

const principalId = '40000000-0000-4000-8000-000000000001';

/** The platform's own server span: opened before any edge code runs, and the only span the edge does not name. */
const isPlatformSpan = ({ kind, name }: Tracer.NativeSpan) =>
  kind === 'server' && name !== 'StorefrontChannelBoundary.request';

/** The edge's host. */
const makeEdge = Effect.fnUntraced(function* makeEdge(
  beforeModuleState: Effect.Effect<void> = Effect.void,
  listingAttempts = channelRouteOwnerAttempts('search.list'),
  listingDeadline: number = deadlineFor('search.list'),
) {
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
  const moduleChecks: string[] = [];

  const hostLive = Layer.mergeAll(
    ModuleStateGateLive.pipe(
      Layer.provide(
        Layer.succeed(TenantModuleStateService, {
          getTenantModuleStates: () =>
            Effect.gen(function* moduleState() {
              yield* beforeModuleState;
              moduleChecks.push('checked');
              return [{ moduleKey: 'commerce.storefront-api', state: 'active' as const }];
            }),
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
    SearchReadSharesLive,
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
            trustedStorefrontResourceId: '80000000-0000-4000-8000-000000000001',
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

  const groupLive = HttpApiBuilder.group(searchApi, 'search', (handlers) =>
    handlers
      .handle('list', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.list' }, answerSearchList))
      .handle('full', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.full' }, answerSearchFull))
      .handle(
        'suggestions',
        publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.suggestions' }, answerSearchSuggestions),
      )
      .handle('preview', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.preview' }, answerSearchPreview)),
  ).pipe(Layer.provide(storefrontChannelBoundaryLive(searchChannelEntrypoint)));
  const web = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(searchApi).pipe(
          Layer.provide(groupLive.pipe(Layer.provide(hostLive))),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(nodeCryptoLayer),
        ),
        { disableLogger: true },
      ),
    ),
    (resource) => Effect.promise(async () => await resource.dispose()),
  );

  /** Every log entry and span the edge writes while it answers; the platform's own server span is the host's. */
  const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const spans: Tracer.NativeSpan[] = [];
  const requestContext = Context.merge(
    yield* Layer.build(owners.transport),
    Context.make(Clock.Clock, clock).pipe(
      Context.add(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: `${issuer}/commerce-customer-context-api`,
          ONTOS_GATEWAY_MODULE_API_KEY: 'module-key',
          ONTOS_SHELL_GATEWAY_BASE_URL: shellBaseUrl,
          ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits(listingAttempts, listingDeadline),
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
            if (!isPlatformSpan(span)) {
              spans.push(span);
            }
            return span;
          },
        }),
      ),
    ),
  );

  interface Sent {
    readonly body?: Schema.JsonObject;
    readonly headers?: Readonly<Record<string, string>>;
    readonly rawBody?: string;
    /** The bearer token; `null` sends none. */
    readonly token?: string | null;
  }

  const send = Effect.fnUntraced(function* send(routeKey: SearchRouteKey | 'search.preview', sent: Sent = {}) {
    const bearer = sent.token === undefined ? yield* token(STOREFRONT_ACCESS_TOKEN_USE) : sent.token;
    const headers = new Headers({ 'content-type': 'application/json', 'ontos-channel': 'B2C', ...sent.headers });
    if (bearer !== null) {
      headers.set('authorization', `Bearer ${bearer}`);
    }
    const init = {
      body: sent.rawBody ?? (sent.body === undefined ? null : JSON.stringify(sent.body)),
      headers,
      method: 'POST',
    };
    const request = new Request(`https://edge.example.test${channelRoutePath(routeKey)}`, init);
    return yield* Effect.promise(async () => {
      const received = await web.handler(request, requestContext);
      return {
        headers: [...received.headers.entries()],
        status: received.status,
        text: await received.text(),
      };
    });
  });

  return { logs, moduleChecks, owners, send, spans, token };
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

/** The same owners in one order: which of two calls made side by side comes first is no part of the contract. */
const sortedKinds = (calls: readonly Outbound[]) => kindsOf(calls).toSorted();

const spanText = (spans: readonly Tracer.NativeSpan[]) =>
  JSON.stringify(spans.map(({ attributes, name }) => ({ attributes: Object.fromEntries(attributes), name })));

/** A question that is also a valid W3C and B3 trace identifier. */
const traceQuestion = '4bf92f3577b34da6a3ce929d0e0e4736';
const callerSpanId = '00f067aa0ba902b7';
const callerCorrelation = 'caller-correlation-42';
/** The question as the caller's trace: W3C with baggage, single-header B3 and multi-header B3. */
const callerTraces = [
  { baggage: `question=${traceQuestion}`, traceparent: `00-${traceQuestion}-${callerSpanId}-01` },
  { b3: `${traceQuestion}-${callerSpanId}-1` },
  { 'x-b3-sampled': '1', 'x-b3-spanid': callerSpanId, 'x-b3-traceid': traceQuestion },
] as const;

/** The declared problems of each Search endpoint, as its published contract encodes them. */
const declaredProblemSchemas = {
  'search.full': {
    400: StorefrontSearchInvalidProblemSchema,
    403: StorefrontSearchForbiddenProblemSchema,
    503: StorefrontSearchUnavailableProblemSchema,
  },
  'search.list': {
    400: StorefrontProductSearchInvalidProblemSchema,
    403: StorefrontProductSearchForbiddenProblemSchema,
    503: StorefrontProductSearchUnavailableProblemSchema,
  },
  'search.suggestions': {
    400: StorefrontSearchSuggestionsInvalidProblemSchema,
    403: StorefrontSearchSuggestionsForbiddenProblemSchema,
    503: StorefrontSearchSuggestionsUnavailableProblemSchema,
  },
} as const;

const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject);

const declaredRefusals = [
  [400, 'REQUEST_INVALID'],
  [403, 'STOREFRONT_NOT_PERMITTED'],
  [503, 'SEARCH_UNAVAILABLE'],
] as const;

const declaredTags = {
  400: 'InvalidProblem',
  403: 'ForbiddenProblem',
  503: 'UnavailableProblem',
} as const;

const endpointTags = {
  'search.full': 'StorefrontSearch',
  'search.list': 'StorefrontProductSearch',
  'search.suggestions': 'StorefrontSearchSuggestions',
} as const;

/** The body Search answers for one declared refusal, valid against the endpoint's own problem schema. */
const declaredProblem = (routeKey: SearchRouteKey, status: (typeof declaredRefusals)[number][0]) => {
  const problem = {
    _tag: `${endpointTags[routeKey]}${declaredTags[status]}`,
    detail: 'Refused by Commerce Search',
    status,
    title: 'Refused',
    type: 'about:blank',
  };
  return decodeJsonObject(
    Schema.encodeUnknownSync(declaredProblemSchemas[routeKey][status])(
      status === 503 ? { ...problem, retryable: true } : problem,
    ),
  );
};

const domainPolicyProblemSchemas = {
  'search.full': StorefrontSearchDomainPolicyProblemSchema,
  'search.list': StorefrontProductSearchDomainPolicyProblemSchema,
  'search.suggestions': StorefrontSearchSuggestionsDomainPolicyProblemSchema,
} as const;

/**
 * Search's one typed refusal of a route, as its published contract encodes it: Customer Context denied the selected
 * Retail profile on Search's own admission. Its 403 stays the storefront's.
 */
const selectionDenied = (routeKey: SearchRouteKey): SearchAnswer => ({
  body: decodeJsonObject(
    Schema.encodeUnknownSync(domainPolicyProblemSchemas[routeKey])({
      _tag: `${endpointTags[routeKey]}DomainPolicyProblem`,
      detail: 'Refused by Commerce Search',
      reasonCode: 'SIGNED_IN_SELECTION_DENIED',
      status: 422,
      title: 'Selection denied',
      type: 'about:blank',
    }),
  ),
  status: 422,
});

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
          // The Registry's lifecycle of the client's own application, so its server can tell why it does not serve.
          expect(answered.text).toContain('"storefrontLifecycle":"SUSPENDED"');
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
        // Distinct delays for the Registry grant, registration, Search grant and Search response.
        const waits = yield* Effect.forEach([3, 7, 13, 29], (millis) =>
          Deferred.make<boolean>().pipe(
            Effect.map((reached) => ({ millis, reached, resume: Promise.withResolvers<boolean>() })),
          ),
        );
        edge.owners.pauses.push(...waits);
        const request = yield* Effect.forkChild(edge.send(routeKey, { body: questionOf(routeKey, canary) }));
        for (const { millis, reached, resume } of waits) {
          yield* Deferred.await(reached);
          yield* TestClock.adjust(millis);
          resume.resolve(true);
        }
        const answered = yield* Fiber.join(request);
        expect([answered.status, answered.text]).toEqual([200, JSON.stringify({ state: 'empty_query' })]);
        expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry', searchAudience, 'search']);
        const holders = edge.owners.calls.filter(({ body }) => body.includes(canary));
        expect(holders.map(({ kind, url }) => [kind, url])).toEqual([
          ['search', `${issuer}/${searchAudience}-api/reads/${searchCapabilityOf(routeKey).split('.api.')[1] ?? ''}`],
        ]);
        expect(JSON.parse(holders[0]?.body ?? '{}')).toEqual(ownerQuestionOf(routeKey, canary));
        expect(recordsOf(edge.logs)).toMatchObject([
          {
            latencyMillis: 52,
            searchDelegationMillis: 13,
            searchOwnerMillis: 29,
            searchPreRegistryMillis: 0,
            searchRegistryMillis: 10,
          },
        ]);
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
    'names a request to Shell with its own generated identifier, then searches on shared answers (%s)',
    (routeKey) =>
      Effect.gen(function* requestIdentifiers() {
        const edge = yield* makeEdge();
        const sent: { exchanges: readonly string[]; searchedWith: string }[] = [];
        for (const _attempt of [1, 2]) {
          edge.owners.calls.length = 0;
          const answered = yield* edge.send(routeKey, { body: questionOf(routeKey, canary) });
          expect(answered.status).toBe(200);
          const search = edge.owners.calls.find(({ kind }) => kind === 'search');
          expect(Number(headerOf(search?.headers ?? [], 'x-ontos-deadline-ms'))).toBe(deadlineFor(routeKey));
          sent.push({
            exchanges: edge.owners.calls
              .filter(({ kind }) => kind === 'exchange')
              .map(({ headers }) => headerOf(headers, 'x-ontos-storefront-request') ?? ''),
            searchedWith: headerOf(search?.headers ?? [], 'authorization') ?? '',
          });
        }
        const [first, second] = sent;
        // The first search asks Shell for the Registry credential and the client's storefront search read, both
        // named with one generated request identifier.
        expect(first?.exchanges).toHaveLength(2);
        expect(first?.exchanges[0]).toMatch(uuid);
        expect(first?.exchanges[1]).toBe(first?.exchanges[0]);
        // The next one within five seconds asks Shell nothing: the Current application and the storefront search read
        // are shared (owner decision of 11 December 2026).
        expect(second?.exchanges).toEqual([]);
        expect(second?.searchedWith).toBe(first?.searchedWith);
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

        const refusing = yield* makeEdge();
        refusing.owners.answers.registry = 'NOT_CURRENT';
        const refused = yield* refusing.send(routeKey, { body: questionOf(routeKey, canary), headers });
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
    'starts a new root trace: a question sent as a W3C or B3 trace context, or as the correlation, stays in the body (%s)',
    (routeKey) =>
      Effect.gen(function* questionTrace() {
        for (const callerTrace of callerTraces) {
          const edge = yield* makeEdge();
          const headers = { ...callerTrace, 'x-correlation-id': callerCorrelation };
          const answered = yield* edge.send(routeKey, { body: questionOf(routeKey, traceQuestion), headers });
          expect(answered.status).toBe(200);
          // Every span of the request, the first one included: the request's server span is the only root.
          expect(edge.spans.filter(({ kind }) => kind === 'server').map(({ name }) => name)).toEqual([
            'StorefrontChannelBoundary.request',
          ]);
          const [server] = edge.spans;
          expect(server?.name).toBe('StorefrontChannelBoundary.request');
          const traceId = server?.traceId ?? '';
          expect(Option.isNone(server?.parent ?? Option.none())).toBe(true);
          expect(traceId).toMatch(/^[0-9a-f]{32}$/u);
          expect(edge.spans.length).toBeGreaterThan(1);
          const spanIds = new Set(edge.spans.map(({ spanId }) => spanId));
          for (const span of edge.spans.slice(1)) {
            expect([span.name, span.traceId]).toEqual([span.name, traceId]);
            expect(span.spanId).not.toBe(callerSpanId);
            expect(spanIds.has(Option.getOrUndefined(span.parent)?.spanId ?? '')).toBe(true);
          }
          const traceparent = new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`, 'u');
          const correlationId = headerOf(answered.headers, 'x-correlation-id');
          expect(correlationId).toMatch(uuid);
          expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry', searchAudience, 'search']);
          for (const { body, headers: sent, kind, url } of edge.owners.calls) {
            expect(headerOf(sent, 'traceparent')).toMatch(traceparent);
            expect(headerOf(sent, 'x-trace-id')).toBe(traceId);
            expect(headerOf(sent, 'x-correlation-id')).toBe(correlationId);
            expect(headerOf(sent, 'baggage')).toBeUndefined();
            expect(headerOf(sent, 'b3')).toBeUndefined();
            const outbound = JSON.stringify([url, sent, kind === 'search' ? '' : body]);
            for (const caller of [traceQuestion, callerSpanId, callerCorrelation]) {
              expect(outbound).not.toContain(caller);
            }
          }
          const observed = JSON.stringify([answered.headers, edge.logs, spanText(edge.spans)]);
          for (const caller of [traceQuestion, callerSpanId, callerCorrelation]) {
            expect(observed).not.toContain(caller);
          }
          expect(recordsOf(edge.logs)).toMatchObject([{ correlationId, routeKey }]);
        }
      }),
  );

  it.effect('counts a Guest timeout in module admission without claiming any Registry or Search call', () =>
    Effect.gen(function* admissionTimeout() {
      const reached = yield* Deferred.make<boolean>();
      const edge = yield* makeEdge(Deferred.succeed(reached, true).pipe(Effect.andThen(Effect.never)));
      const route = 'search.full';
      const request = yield* Effect.forkChild(edge.send(route, { body: questionOf(route, canary) }));
      yield* Deferred.await(reached);
      yield* TestClock.adjust(deadlineFor(route));
      const answer = yield* Fiber.join(request);
      expect([answer.status, problemCode(answer.text)]).toEqual([504, 'OWNER_SERVICE_TIMEOUT']);
      expect(edge.owners.calls).toEqual([]);
      const records = recordsOf(edge.logs);
      expect(records).toMatchObject([
        { latencyMillis: deadlineFor(route), searchPreRegistryMillis: deadlineFor(route) },
      ]);
      expect(records[0]).not.toHaveProperty('searchRegistryMillis');
      expect(records[0]).not.toHaveProperty('searchDelegationMillis');
      expect(records[0]).not.toHaveProperty('searchOwnerMillis');
    }),
  );

  it.effect.each(searchRouteKeys)(
    'asks no anonymous question on the B2B Channel, and never delegates Search for one (%s)',
    (routeKey) =>
      Effect.gen(function* businessChannel() {
        const edge = yield* makeEdge();
        const anonymous = yield* edge.send(routeKey, {
          body: questionOf(routeKey, 'drill'),
          headers: { 'ontos-channel': 'B2B' },
        });
        expect([anonymous.status, problemCode(anonymous.text)]).toEqual([401, 'CUSTOMER_SESSION_REQUIRED']);
        // A signed-in buyer still names the company: the B2B Channel has no Guest question.
        const unselected = yield* edge.send(routeKey, {
          body: questionOf(routeKey, 'drill'),
          headers: { 'ontos-channel': 'B2B', 'ontos-customer-session': sessionCookie },
        });
        expect([unselected.status, problemCode(unselected.text)]).toEqual([403, 'STOREFRONT_CHANNEL_FORBIDDEN']);
        expect(recordsOf(edge.logs)[0]).not.toHaveProperty('searchPreRegistryMillis');
        expect(kindsOf(edge.owners.calls)).not.toContain(searchAudience);
        expect(kindsOf(edge.owners.calls)).not.toContain('search');
      }),
  );

  it.effect.each(searchRouteKeys)(
    'refuses a locale that is no language tag as REQUEST_INVALID without a Search credential (%s)',
    (routeKey) =>
      Effect.gen(function* badLocale() {
        const edge = yield* makeEdge();
        for (const badTag of ['cs_CZ', 'cs-CZ, en', 'x']) {
          const answered = yield* edge.send(routeKey, { body: { ...questionOf(routeKey, 'drill'), locale: badTag } });
          expect([answered.status, problemCode(answered.text)]).toEqual([400, 'REQUEST_INVALID']);
        }
        // The Current application is asked once and shared by the later searches.
        expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry']);
        expect(recordsOf(edge.logs).map(({ failedOwner }) => failedOwner)).toEqual([undefined, undefined, undefined]);
        // A well-formed tag in another spelling is a language tag; Search matches it.
        const otherSpelling = yield* edge.send(routeKey, {
          body: { ...questionOf(routeKey, 'drill'), locale: 'cs-cz' },
        });
        expect(otherSpelling.status).toBe(200);
        expect(JSON.parse(edge.owners.calls.at(-1)?.body ?? '{}')).toMatchObject({ languageTag: 'cs-cz' });
      }),
  );

  it.effect.each(declaredRefusals)(
    'answers the declared Search problem %s through the published client as %s',
    ([status, code]) =>
      Effect.gen(function* declaredRefusal() {
        for (const routeKey of searchRouteKeys) {
          const edge = yield* makeEdge();
          edge.owners.answers.search = {
            body: declaredProblem(routeKey, status),
            headers: { 'retry-after': '30' },
            status,
          };
          const answered = yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
          expect([answered.status, problemCode(answered.text)]).toEqual([status, code]);
          // Search's declared outage is retryable after the delay it stated; a refusal states none.
          expect(headerOf(answered.headers, 'retry-after')).toBe(status === 503 ? '30' : undefined);
          expect(JSON.parse(answered.text).retryable === true).toBe(status === 503);
          expect(recordsOf(edge.logs)).toMatchObject([
            {
              failedOwner: searchAudience,
              outcomeCode: code,
              ownerCapability: searchCapabilityOf(routeKey),
              ownersCalled: ['storefront-registry', searchAudience],
              routeKey,
            },
          ]);
        }
      }),
  );

  it.effect.each(searchRouteKeys)(
    'answers an actual HTTP 429 of Search as REQUEST_LIMIT_EXCEEDED with the delay it stated, and nothing else (%s)',
    (routeKey) =>
      Effect.gen(function* throttled() {
        // The edge's clock is frozen at 2023-11-14T22:13:20Z, a Tuesday.
        for (const [answer, delay] of [
          [limited({ 'retry-after': '7' }), '7'],
          [limited({ 'retry-after': '0000000007' }), '7'],
          [limited({ 'retry-after': '0' }), '1'],
          [limited({ 'retry-after': 'Tue, 14 Nov 2023 22:13:50 GMT' }), '30'],
          [limited({ 'retry-after': 'Tuesday, 14-Nov-23 22:14:20 GMT' }), '60'],
          [limited({ 'retry-after': 'Tue Nov 14 22:13:27 2023' }), '7'],
          [limited({ 'retry-after': 'Tue, 14 Nov 2023 22:13:00 GMT' }), '1'],
          [limited({}), undefined],
          [limited({ 'retry-after': 'soon' }), undefined],
          [limited({ 'retry-after': '-7' }), undefined],
          [limited({ 'retry-after': '7.5' }), undefined],
          [limited({ 'retry-after': 'Mon, 14 Nov 2023 22:13:50 GMT' }), undefined],
          [limited({ 'retry-after': 'Thu, 31 Feb 2024 00:00:00 GMT' }), undefined],
          [limited({ 'retry-after': '2023-11-14T22:13:50Z' }), undefined],
        ] as const) {
          const edge = yield* makeEdge();
          edge.owners.answers.search = answer;
          const answered = yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
          expect([answered.status, problemCode(answered.text)]).toEqual([429, 'REQUEST_LIMIT_EXCEEDED']);
          expect(headerOf(answered.headers, 'retry-after')).toBe(delay);
          expect(recordsOf(edge.logs)).toMatchObject([{ failedOwner: searchAudience, routeKey }]);
        }
        // An answer that is no outage Search declared states no delay, whatever header it carries.
        const malformed = { body: { state: 'unknown' }, headers: { 'retry-after': '30' }, status: 200 } as const;
        for (const answer of ['network failure', searchAnswer({ state: 'unknown' }), malformed] as const) {
          const edge = yield* makeEdge();
          edge.owners.answers.search = answer;
          const answered = yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
          expect([answered.status, problemCode(answered.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
          expect(headerOf(answered.headers, 'retry-after')).toBeUndefined();
        }
      }),
  );
});

/** A Product search with one attribute filter: listed values or one range. */
const attributeFilter = (
  filter: { readonly range: Schema.JsonObject } | { readonly values: readonly Schema.JsonObject[] },
) => ({
  filters: {
    attributes: ['range' in filter ? { attributeId, range: filter.range } : { attributeId, values: filter.values }],
  },
  locale,
  query: 'drill',
});
const measured = (amount: string, unit = unitId) => ({ amount, kind: 'measurement', unitId: unit });

describe('Commerce Search routes: the attribute filters of a Product search', () => {
  it.effect('refuses an inverted range and repeated values as REQUEST_INVALID without a Search credential', () =>
    Effect.gen(function* invalidFilters() {
      const edge = yield* makeEdge();
      const invalid = [
        // Equal as floating point numbers, but the lower bound is above the upper one.
        { range: { max: '0.3', min: '0.30000000000000000001', unitId } },
        { range: { max: '-10.5', min: '-10.25', unitId } },
        {
          values: [
            { kind: 'text', text: 'red' },
            { kind: 'text', text: 'red' },
          ],
        },
        { values: [measured('1'), measured('1.0')] },
        { values: [measured('0'), measured('-0.00')] },
      ];
      for (const filter of invalid) {
        const answered = yield* edge.send('search.list', { body: attributeFilter(filter) });
        expect([answered.status, problemCode(answered.text)]).toEqual([400, 'REQUEST_INVALID']);
      }
      expect(kindsOf(edge.owners.calls)).not.toContain(searchAudience);
    }),
  );

  it.effect('asks Search for ordered ranges and values that differ in value or unit', () =>
    Effect.gen(function* validFilters() {
      const edge = yield* makeEdge();
      const valid = [
        { range: { max: '0.30000000000000000001', min: '0.3', unitId } },
        { range: { max: '1', min: '1.000', unitId } },
        { values: [measured('1'), measured('1', otherUnitId), measured('1.5')] },
        {
          values: [
            { kind: 'text', text: 'red' },
            { kind: 'text', text: 'Red' },
          ],
        },
      ];
      for (const filter of valid) {
        const answered = yield* edge.send('search.list', { body: attributeFilter(filter) });
        expect(answered.status).toBe(200);
      }
      expect(kindsOf(edge.owners.calls).filter((kind) => kind === 'search')).toHaveLength(valid.length);
    }),
  );
});

/** The storefront workload's channel of one admitted request, without the boundary: every credential is recorded. */
const directChannel = (audiences: string[]): StorefrontChannelRequestContext => ({
  channel: 'B2C',
  correlationId: 'support-42',
  delegate: (audience: string) =>
    Effect.sync(() => {
      audiences.push(audience);
      return {
        apiBaseUrl: new URL(`${issuer}/${audience}-api`),
        authorization: Redacted.make('Bearer delegated'),
        compositionRevision: 'revision-1',
      };
    }),
  refuse: (cause) => makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
  sellingLegalEntityId: '70000000-0000-4000-8000-000000000001',
  startedAtMillis: 0,
  storefrontAppId: 'shop-a',
  tenantId,
});

/** The public code a handler refused with. */
const refusalOf = <Answer, Requirements>(answer: Effect.Effect<Answer, { readonly code: string }, Requirements>) =>
  answer.pipe(
    Effect.flip,
    Effect.map(({ code }) => code),
  );

describe('Commerce Search routes: the question as Search reads it', () => {
  it.effect('refuses a mapped question Search would not accept before any Search credential is taken', () =>
    Effect.gen(function* ownerCodec() {
      const calls: string[] = [];
      const fetch: typeof globalThis.fetch = (input) => {
        calls.push(new Request(input).url);
        return Promise.resolve(json(200, { state: 'empty_query' }));
      };
      const audiences: string[] = [];
      const channel = directChannel(audiences);
      const payload = { locale: 'cs_CZ', query: 'drill' };
      const refusals = yield* Effect.all([
        refusalOf(answerSearchList({ payload }, channel)),
        refusalOf(answerSearchFull({ payload }, channel)),
        refusalOf(answerSearchSuggestions({ payload }, channel)),
      ]).pipe(
        Effect.provideContext(channelOutboundTransport),
        Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
      );
      expect(refusals).toEqual(['REQUEST_INVALID', 'REQUEST_INVALID', 'REQUEST_INVALID']);
      expect(audiences).toEqual([]);
      expect(calls).toEqual([]);
    }),
  );
});

const productRef = catalogRef('product', productId);
const variantRef = catalogRef('variant', variantId);
const packageOption = {
  kind: 'package_option',
  packageDefinitionRef: catalogRef('package-definition', packageId),
  variantRef,
};
const unitRef = catalogRef('unit', unitId);
const definitionRef = catalogRef('attribute-definition', attributeId);
const productHit = {
  identity: { kind: 'product', productRef },
  matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'prefix' }],
  title: 'Drill',
};
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' };
const publicProduct = {
  link: unavailableLink,
  matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'PREFIX' }],
  name: 'Drill',
  productId,
};
const productAnswer = (route: SearchRouteKey, hit: Schema.JsonObject) => {
  const hits = [hit];
  if (route === 'search.suggestions') {
    return searchAnswer({ groups: [{ group: 'PRODUCTS', hits }], state: 'suggestions' });
  }
  return searchAnswer(
    route === 'search.list'
      ? { appliedSort: 'RELEVANCE', ...searchOffer, products: { hits }, state: 'results' }
      : {
          categories: { state: 'disabled' },
          content: { state: 'disabled' },
          groupOrder,
          products: { hits, state: 'ready' },
          state: 'results',
        },
  );
};
const categoryHit = {
  identity: { categoryRef: catalogRef('product-category', categoryId), kind: 'category' },
  title: 'Drills',
};
const contentHit = {
  identity: {
    contentRef: {
      moduleId: 'commerce.content',
      resourceId: contentId,
      resourceType: 'commerce.content.content',
      tenantId,
    },
    kind: 'content',
    language: locale,
    pageUse: 'buying-guide',
    publicationRevision: 'publication-revision-9',
    publicationScope: { kind: 'TENANT' },
    representationId: 'representation-3',
  },
  title: 'Choosing a drill',
};
const guideLink = { state: 'available', url: 'https://shop.example.test/guides/choosing-a-drill' };
const linkedGuide = {
  ...contentHit,
  identity: { ...contentHit.identity, pageUse: 'tool-guide' },
  link: guideLink,
};
const unroutedGuide = {
  ...contentHit,
  identity: { ...contentHit.identity, pageUse: 'user-guide' },
  link: { reason: 'NO_ROUTE', state: 'unavailable' },
};
const publicCategory = { categoryId, link: unavailableLink, name: 'Drills' };
const publicContent = {
  contentId,
  language: locale,
  link: unavailableLink,
  name: 'Choosing a drill',
  useKey: 'buying-guide',
};
const publicGuide = { ...publicContent, link: guideLink, useKey: 'tool-guide' };
const publicUnroutedGuide = {
  ...publicContent,
  link: { reason: 'NO_ROUTE', state: 'unavailable' },
  useKey: 'user-guide',
};
/** Owner identities and revisions that never reach the public answer. */
const ownerOnly = [
  tenantId,
  secondVariantId,
  thirdVariantId,
  'publication-revision-9',
  'representation-3',
  'commerce.catalog',
];

const contentOwnerOnly = [
  ...ownerOnly,
  'commerce.content',
  'publicationScope',
  'TENANT',
  'representationId',
  'publicationRevision',
];

const signedHeaders = { ...callerTraces[0], 'ontos-customer-session': sessionCookie, 'x-correlation-id': canary };
const retailBody = { ...questionOf('search.list', canary), locale: 'cs-cz', retail };
const pricedBody = { ...retailBody, retail: { ...retail, pricing: 'one_unit' } };
const retailRequest = { body: retailBody, headers: signedHeaders };

/** Include exception causes, not only the span names and attributes. A transport may quote the whole body. */
const expectPrivate = (
  edge: { readonly logs: readonly unknown[]; readonly spans: readonly Tracer.NativeSpan[] },
  answer: { readonly headers: Outbound['headers']; readonly status: number; readonly text: string },
  additionalSecrets: readonly string[] = [],
) => {
  const exceptions = edge.spans.flatMap(({ status }) =>
    Predicate.isTagged(status, 'Ended') && Exit.isFailure(status.exit)
      ? Cause.prettyErrors(status.exit.cause, { includeCauseInStack: true }).map(({ stack }) => stack)
      : [],
  );
  const diagnostics = JSON.stringify([answer, edge.logs, spanText(edge.spans), exceptions]);
  for (const secret of [
    canary,
    sessionCookie,
    traceQuestion,
    discoveryProof,
    continuationProof,
    retail.retailProfileId,
    portalSession.sessionRef,
    ...additionalSecrets,
  ]) {
    expect(diagnostics.includes(secret)).toBe(false);
  }
};

const expectRetailHops = (
  calls: readonly Outbound[],
  compositionRevision: string,
  page: { readonly cursor?: string },
  expectedProof: string,
  pricing?: 'one_unit',
) => {
  const hop = (name: string) =>
    Option.getOrThrow(Option.fromNullishOr(calls.find(({ audience, kind }) => (audience ?? kind) === name)));
  const session = hop('session');
  const customer = hop(customerAudience);
  const proof = hop('proof');
  const workload = hop(searchAudience);
  const search = hop('search');
  expect(headerOf(session.headers, 'cookie')).toBe(sessionCookie);
  expect(JSON.parse(customer.body)).toMatchObject({
    audience: customerAudience,
    authenticationRef: portalSession.sessionRef,
    compositionRevision,
    providerSubjectId: portalSession.providerSubjectId,
  });
  expect(JSON.parse(workload.body)).toMatchObject({
    audience: searchAudience,
    compositionRevision,
    legalEntityScope: 'subject',
    subject: { _tag: 'Assertion' },
  });
  for (const call of [proof, search]) {
    expect(headerOf(call.headers, 'x-ontos-composition-revision')).toBe(compositionRevision);
    expect(headerOf(call.headers, 'x-ontos-deadline-ms')).toBe('5000');
  }
  expect(headerOf(proof.headers, 'authorization')).toBe('Bearer customer');
  expect(JSON.parse(proof.body)).toEqual({
    ...retail,
    channel: 'B2C',
    languageTag: locale,
    storefrontAppId: 'shop-a',
    tenantId,
  });
  expect(headerOf(search.headers, 'authorization')).toBe('Bearer delegated');
  expect(JSON.parse(search.body)).toEqual({
    ...ownerQuestionOf('search.list', canary),
    ...page,
    retail: {
      discoveryProof: expectedProof,
      marketId: retail.marketId,
      ...(pricing === undefined ? undefined : { pricing }),
    },
  });
  const requestId = headerOf(workload.headers, 'x-ontos-storefront-request');
  expect(requestId).toMatch(uuid);
  expect(requestId).toBe(headerOf(hop('storefront-registry').headers, 'x-ontos-storefront-request'));
  return requestId;
};

/** One priced Retail listing of one Product, a bare Variant and a package, as each owner answers it in turn. */
const pricedListingScript = (renewal: 'fresh' | 'replayed' | 'faceted' = 'fresh') => {
  // `faceted`: a fresh renewal of a question with facets on a storefront that offers the Price facet.
  const faceted = renewal === 'faceted';
  const operationTime = new Date(frozenMillis).toISOString();
  const validUntil = new Date(frozenMillis + 25_000).toISOString();
  const wire = makeCatalogSearchPricingWire({
    amount: '1',
    assessedAt: DateTime.makeUnsafe(frozenMillis),
    tenantId,
    validUntil: DateTime.makeUnsafe(pricingLeaseEnd(operationTime)),
  });
  const { expectedBasis, group, id, response } = wire;
  const marketId = id(12);
  const buyerId = id(15);
  const sellingLegalEntityId = '70000000-0000-4000-8000-000000000001';
  const profileId = retail.retailProfileId;
  const scope = {
    channelId: 'B2C',
    currencyCode: 'CZK',
    marketId,
    operationTime,
    outcome: 'ISSUED',
    sellingLegalEntityId,
    validUntil,
  };
  const page = (seed: number) => ({
    appliedSort: 'RELEVANCE',
    ...pricedOffer,
    ...(faceted ? { facets: { groups: [], state: 'ready' } } : undefined),
    products: {
      hits: [{ ...productHit, identity: { kind: 'product', productRef: wire.productRef } }],
      total: { kind: 'exact', value: 1 },
    },
    retailPricing: {
      catalog: {
        kind: 'verified',
        pricing: {
          ...response,
          handoffs: response.handoffs.map(({ evidence, ...handoff }, index) => ({
            ...handoff,
            evidence: { ...evidence, membership: { ...evidence.membership, attestationId: id(seed + index) } },
          })),
        },
        selections: { basis: expectedBasis, kind: 'verified', products: [group] },
      },
      context: {
        channel: 'B2C',
        evaluatedAt: operationTime,
        evidenceRef: `v1:${'a'.repeat(64)}`,
        languageTag: locale,
        marketId,
        nextApplicabilityBoundary: validUntil,
        principalId: buyerId,
        retailProfileId: profileId,
        sellingLegalEntityId,
        storefrontAppId: 'shop-a',
        storefrontApplicationId: id(13),
        subject: { bindingId: id(14), kind: 'RETAIL', profileId },
        tenantId,
        visibility: 'PUBLIC',
      },
      // Both the bare Variant and its package are relevant: the Product shows and is ordered by both prices.
      priceCohorts: [{ productRef: wire.productRef, selections: group.selections.map(({ selection }) => selection) }],
      ...(faceted ? ({ priceFacet: true } as const) : undefined),
      publication: 'b'.repeat(64),
      validUntil,
    },
    state: 'results',
  });
  const purchasingContext = {
    accessDecision: { decisionRef: 'access', decisionRevision: '1' },
    actor: { kind: 'PRINCIPAL', principalId: buyerId },
    commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
    contextRef: 'context',
    contextRevision: '1',
    currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
    subject: {
      authorizationSubject: { kind: 'RETAIL' },
      kind: 'PROFILE',
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: profileId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
    },
  };
  const original = page(20);
  const renewed = page(renewal === 'replayed' ? 20 : 30);
  const { handoffs } = original.retailPricing.catalog.pricing;
  const purchases = handoffs.map((catalog) => ({
    decision: {
      commercialScope: { channelId: 'B2C', marketId, sellingLegalEntityId },
      currencyCode: 'CZK',
      lines: [
        {
          catalog,
          occurrenceId: catalog.evidence.membership.attestationId,
          pricingBasis: { quantity: '1', unitRef: wire.unitRef },
        },
      ],
      monetaryBoundary: 'PRE_TAX',
      operationTime,
      purchasingContext,
      tenantId,
    },
    subject: purchasingContext.subject,
  }));
  const prices = {
    kind: 'verified',
    noApplicablePrice: [],
    prices: handoffs
      .map((catalog, index) => ({
        amount: index === 0 ? '12.50' : '25.75',
        currencyCode: 'CZK',
        monetaryBoundary: 'PRE_TAX',
        nextApplicabilityBoundary: validUntil,
        observedAt: operationTime,
        occurrenceId: catalog.evidence.membership.attestationId,
      }))
      .toReversed(),
  };
  const market = { ...scope, marketContextRef: 'market' };
  const customerContext = { ...scope, purchasingContext };
  /** Proof, Search, storefront and customer purchasing contexts, then Pricing; renewal follows only released prices. */
  const reads = (pricing: ListingRead, searched: Schema.JsonObject = original): ListingRead[] => [
    issued,
    searched,
    market,
    customerContext,
    pricing,
    { ...issued, discoveryProof: continuationProof },
    renewed,
  ];
  const body = {
    ...(faceted ? { facets: true } : undefined),
    locale,
    query: canary,
    retail: { marketId, pricing: 'one_unit', retailProfileId: profileId },
  };
  return {
    body,
    buyerId,
    customerContext,
    handoffs,
    market,
    marketId,
    operationTime,
    original,
    prices,
    profileId,
    purchases,
    reads,
    renewed,
    sellingLegalEntityId,
    wire,
  };
};

describe('Retail public Product listing', () => {
  it.effect.each(['fresh', 'replayed', 'faceted'] as const)(
    'spends eight attempts on signed one-unit pricing with %s renewal',
    (renewal) =>
      Effect.gen(function* pricedListing() {
        // `faceted`: a fresh renewal of a question with facets on a storefront that offers the Price facet.
        const faceted = renewal === 'faceted';
        const edge = yield* makeEdge(Effect.void, 8);
        const { answers, calls } = edge.owners;
        const priced = pricedListingScript(renewal);
        const { buyerId, handoffs, marketId, operationTime, profileId, purchases, renewed, wire } = priced;
        expect(buyerId).not.toBe(principalId);
        answers.listingReads = priced.reads(priced.prices);
        const answer = yield* edge.send('search.list', { body: priced.body, headers: signedHeaders });
        const proof = [customerAudience, 'issue-storefront-discovery-proof', 'customer'] as const;
        const search = [searchAudience, 'storefront-product-search', 'workload'] as const;
        // As `listingSteps` names them; the first Search and the two purchasing contexts run side by side.
        const steps = [
          proof,
          search,
          [customerAudience, 'storefront-purchasing-context', 'workload'],
          [customerAudience, 'customer-purchasing-context', 'customer'],
          ['pricing', 'current-pricing-alternatives', 'customer'],
          proof,
          search,
        ] as const;
        expect(sortedKinds(calls)).toEqual(
          [
            'storefront-registry',
            'registry',
            'session',
            ...steps.flatMap(([audience]) => [audience, 'read']),
          ].toSorted(),
        );
        const reads = calls.filter(({ kind }) => kind === 'read');
        const readAt = (step: number) => {
          const [, path] = steps[step] ?? [];
          const occurrence = steps.slice(0, step).filter(([, name]) => name === path).length;
          return Option.getOrThrow(
            Option.fromNullishOr(reads.filter(({ url }) => readNameOf(url) === path)[occurrence]),
          );
        };
        // The contexts wait for the proof and for each other; Pricing waits for them and for Search; renewal for Pricing.
        for (const [earlier, later] of [
          [0, 1],
          [0, 2],
          [2, 3],
          [1, 4],
          [3, 4],
          [4, 5],
          [5, 6],
        ] as const) {
          expect(calls.indexOf(readAt(earlier))).toBeLessThan(calls.indexOf(readAt(later)));
        }
        const discovery = {
          channel: 'B2C',
          languageTag: locale,
          marketId,
          retailProfileId: profileId,
          storefrontAppId: 'shop-a',
          tenantId,
        };
        const question = (proofValue: string) => ({
          ...(faceted ? { facets: 'include' } : undefined),
          languageTag: locale,
          query: canary,
          retail: { discoveryProof: proofValue, marketId, pricing: 'one_unit' },
        });
        expect(steps.map((_step, index) => JSON.parse(readAt(index).body))).toStrictEqual([
          discovery,
          question(discoveryProof),
          { channel: 'B2C', marketId },
          { marketContextRef: 'market', subject: { kind: 'RETAIL', profileId } },
          { purchases },
          discovery,
          question(continuationProof),
        ]);
        const { compositionRevision } = edge.owners;
        const correlation = headerOf(answer.headers, 'x-correlation-id');
        expect(correlation).toMatch(uuid);
        for (const { body, headers, kind, url } of calls) {
          expect(headerOf(headers, 'x-correlation-id')).toBe(correlation);
          expect(headerOf(headers, 'x-ontos-storefront-search-read')).toBeUndefined();
          expect(headerOf(headers, 'x-trace-id')).toMatch(/^[0-9a-f]{32}$/u);
          expect(headerOf(headers, 'x-trace-id')).not.toBe(traceQuestion);
          for (const secret of [discoveryProof, continuationProof]) {
            expect(JSON.stringify([headers, url])).not.toContain(secret);
            if (kind !== 'read') {
              expect(body).not.toContain(secret);
            }
          }
        }
        for (const [index, [audience, path, actor]] of steps.entries()) {
          const read = readAt(index);
          // Each read spends the one grant issued for it: `grant-N` is the Nth recorded call.
          const [, issuedAs = ''] = headerOf(read.headers, 'authorization')?.split('Bearer grant-') ?? [];
          const grant = Option.getOrThrow(Option.fromNullishOr(calls[Number(issuedAs) - 1]));
          expect(grant.audience).toBe(audience);
          expect(grant.url).toBe(
            `${shellBaseUrl}/auth/${actor === 'customer' ? 'identity/external' : 'delegated'}/gateway-context`,
          );
          if (actor === 'workload') {
            expect(JSON.parse(grant.body)).not.toHaveProperty('authenticationRef');
            expect(JSON.parse(grant.body)).not.toHaveProperty('providerSubjectId');
          }
          expect(new URL(read.url).pathname).toBe(`/${audience}-api/reads/${path}`);
          expect(JSON.parse(grant.body)).toMatchObject({
            audience,
            compositionRevision,
            ...(actor === 'customer'
              ? { authenticationRef: portalSession.sessionRef, providerSubjectId: portalSession.providerSubjectId }
              : { legalEntityScope: 'subject', subject: { _tag: 'Assertion' } }),
          });
          expect(headerOf(read.headers, 'x-ontos-composition-revision')).toBe(compositionRevision);
          expect(headerOf(read.headers, 'x-ontos-deadline-ms')).toBe(audience === 'pricing' ? '4750' : '5000');
          for (const hop of [grant, read]) {
            expect(headerOf(hop.headers, 'cookie')).toBeUndefined();
          }
        }
        expect(new Set(reads.map(({ headers }) => headerOf(headers, 'authorization'))).size).toBe(steps.length);
        expect(recordsOf(edge.logs)).toMatchObject([{ correlationId: correlation, routeKey: 'search.list' }]);
        expect(edge.spans.length).toBeGreaterThan(0);
        expectPrivate(edge, { ...answer, text: '' }, ['12.50', '25.75']);
        expectPrivate(edge, answer, [
          'grant-',
          buyerId,
          ...[...handoffs, ...renewed.retailPricing.catalog.pricing.handoffs].map(
            ({ evidence }) => evidence.membership.attestationId,
          ),
          ...(renewal === 'replayed' ? ['12.50', '25.75'] : []),
        ]);
        if (renewal === 'replayed') {
          expect([answer.status, problemCode(answer.text)]).toEqual([503, 'CUSTOMER_DATA_UNAVAILABLE']);
          expect(answer.text).not.toContain('Drill');
          return;
        }
        const display = {
          authority: 'DISPLAY_ONLY',
          currencyCode: 'CZK',
          evaluatedAt: operationTime,
          outcome: 'PRICED',
          quantity: '1',
          taxBasis: 'PRE_TAX',
          unitId: wire.unitRef.resourceId,
          variantId: wire.variantRef.resourceId,
        };
        expect(answer.status).toBe(200);
        // The Price facet ranges over the Product's minimum, 12.50: its package at 25.75 is not its price.
        const priceFacet = {
          currencyCode: 'CZK',
          key: { kind: 'price' },
          kind: 'range',
          max: '12.50',
          min: '12.50',
          unitId: wire.unitRef.resourceId,
        };
        expect(JSON.parse(answer.text)).toStrictEqual({
          ...(faceted ? { facets: { items: [priceFacet], state: 'ready' } } : undefined),
          items: [
            {
              ...publicProduct,
              prices: [
                { ...display, amount: '12.50' },
                { ...display, amount: '25.75', packageId: wire.optionRef.resourceId },
              ],
              productId: wire.productRef.resourceId,
            },
          ],
          // A released priced answer states its price policy and offers both price orders.
          metricScope: 'MATCHING_SELECTIONS',
          sort: 'RELEVANCE',
          sorts: pricedOffer.sorts,
          state: 'results',
          total: 1,
        });
      }),
  );
  it.effect('permits unpriced Retail listings at seven attempts but refuses pricing before proof issuance', () =>
    Effect.gen(function* insufficientPriceBudget() {
      const edge = yield* makeEdge(Effect.void, 7);
      edge.owners.answers.search = productAnswer('search.list', productHit);
      expect((yield* edge.send('search.list', retailRequest)).status).toBe(200);
      edge.owners.calls.length = 0;
      const refused = yield* edge.send('search.list', { body: pricedBody, headers: signedHeaders });
      expect([refused.status, problemCode(refused.text)]).toEqual([503, 'STOREFRONT_CONFIGURATION_UNAVAILABLE']);
      expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry', 'session']);
      expectPrivate(edge, refused);
    }),
  );
  it.effect(
    'checks the customer and releases only a proof to the storefront workload, on every page even after a warm Guest read',
    () =>
      Effect.gen(function* signedInListing() {
        const edge = yield* makeEdge();
        const { answers, calls, compositionRevision } = edge.owners;
        answers.search = productAnswer('search.list', productHit);
        const guest = yield* edge.send('search.list', {
          body: questionOf('search.list', canary),
          headers: { 'ontos-customer-session': 'not-a-portal-session' },
        });
        expect(guest.status).toBe(200);
        expect(kindsOf(calls)).toEqual(['storefront-registry', 'registry', searchAudience, 'search']);
        expect(headerOf(calls[2]?.headers ?? [], 'x-ontos-storefront-search-read')).toBe('search');
        const correlations = new Set([headerOf(guest.headers, 'x-correlation-id')]);
        const requestIds = new Set<string | undefined>();
        for (const [page, expectedProof] of [
          [{}, discoveryProof],
          [{ cursor: 'next-page' }, continuationProof],
        ] as const) {
          calls.length = 0;
          answers.proof = { ...issued, discoveryProof: expectedProof };
          const answer = yield* edge.send('search.list', { body: { ...retailBody, ...page }, headers: signedHeaders });
          expect(answer.status).toBe(200);
          // A question that asks neither prices nor stock states no price policy.
          expect(JSON.parse(answer.text)).toStrictEqual({
            items: [publicProduct],
            sort: 'RELEVANCE',
            sorts: searchOffer.sorts,
            state: 'results',
          });
          const correlation = headerOf(answer.headers, 'x-correlation-id');
          expect(correlation).toMatch(uuid);
          correlations.add(correlation);
          expect(kindsOf(calls)).toEqual([
            'storefront-registry',
            'registry',
            'session',
            customerAudience,
            'proof',
            searchAudience,
            'search',
          ]);
          for (const { headers, url } of calls) {
            expect(headerOf(headers, 'x-correlation-id')).toBe(correlation);
            expect(headerOf(headers, 'x-ontos-storefront-search-read')).toBeUndefined();
            expect(headerOf(headers, 'x-trace-id')).toMatch(/^[0-9a-f]{32}$/u);
            expect(headerOf(headers, 'x-trace-id')).not.toBe(traceQuestion);
            expect(JSON.stringify([headers, url])).not.toContain(expectedProof);
          }
          requestIds.add(expectRetailHops(calls, compositionRevision, page, expectedProof));
          expectPrivate(edge, answer);
        }
        expect(correlations.size).toBe(3);
        expect(requestIds.size).toBe(2);
        expect(edge.moduleChecks).toHaveLength(3);
        const records = recordsOf(edge.logs);
        expect(records.map(({ actorKind }) => actorKind)).toEqual(['guest', 'retail', 'retail']);
        expect(
          records.map(
            (record) => Object.keys(record).filter((key) => key.startsWith('search') && key.endsWith('Millis')).length,
          ),
        ).toEqual([4, 0, 0]);
        // The signed requests neither consume nor replace the Guest shares.
        calls.length = 0;
        yield* edge.send('search.list', { body: questionOf('search.list', canary) });
        expect(kindsOf(calls)).toEqual(['search']);
        expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual(ownerQuestionOf('search.list', canary));
      }),
  );

  it.effect('answers a Guest and an unpriced customer the facets Search counted and never a Price facet', () =>
    Effect.gen(function* unpricedFacets() {
      const edge = yield* makeEdge();
      const brandRef = catalogRef('brand', brandId);
      edge.owners.answers.search = searchAnswer({
        appliedSort: 'RELEVANCE',
        ...searchOffer,
        facets: {
          groups: [
            { key: { kind: 'brand' }, kind: 'values', values: [{ count: 1, value: { brandRef, kind: 'brand' } }] },
          ],
          state: 'ready',
        },
        products: { hits: [productHit], total: { kind: 'exact', value: 1 } },
        state: 'results',
      });
      const guest = yield* edge.send('search.list', { body: questionOf('search.list', canary) });
      const customer = yield* edge.send('search.list', retailRequest);
      for (const answer of [guest, customer]) {
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.text)).toStrictEqual({
          facets: {
            items: [
              { key: { kind: 'brand' }, kind: 'values', values: [{ count: 1, value: { brandId, kind: 'brand' } }] },
            ],
            state: 'ready',
          },
          items: [publicProduct],
          sort: 'RELEVANCE',
          sorts: searchOffer.sorts,
          state: 'results',
          total: 1,
        });
      }
      const asked = edge.owners.calls.filter(({ kind }) => kind === 'search').map(({ body }) => JSON.parse(body));
      expect(asked).toHaveLength(2);
      // Neither question asks Search for prices, so no cohorts and no Price facet can come back.
      for (const question of asked) {
        expect(question.retail?.pricing).toBeUndefined();
      }
    }),
  );

  it.effect('refuses a malformed or oversized stream before sharing or delegating', () =>
    Effect.gen(function* invalidBody() {
      const edge = yield* makeEdge();
      const malformed = yield* edge.send('search.list', { headers: signedHeaders, rawBody: `{"retail":${canary}` });
      const oversized = yield* edge.send('search.list', {
        body: { ...retailBody, cursor: 'x'.repeat(maxBodyBytes) },
        headers: signedHeaders,
      });
      expect([malformed.status, problemCode(malformed.text)]).toEqual([400, 'REQUEST_INVALID']);
      expect([oversized.status, problemCode(oversized.text)]).toEqual([413, 'REQUEST_TOO_LARGE']);
      expect(edge.moduleChecks).toEqual([]);
      expect(edge.owners.calls).toEqual([]);
      expectPrivate(edge, malformed);
    }),
  );

  it.effect('does not expose a customer credential in a portal or delegation failure', () =>
    Effect.gen(function* authFailure() {
      const edge = yield* makeEdge();
      edge.owners.answers.session = 'network failure';
      const portal = yield* edge.send('search.list', retailRequest);
      expect([portal.status, problemCode(portal.text)]).toEqual([503, 'AUTHORIZATION_UNAVAILABLE']);
      expect(kindsOf(edge.owners.calls).at(-1)).toBe('session');
      expectPrivate(edge, portal);
      edge.owners.answers.session = 'authenticated';
      edge.owners.answers.failedExchange = customerAudience;
      const exchange = yield* edge.send('search.list', retailRequest);
      expect([exchange.status, problemCode(exchange.text)]).toEqual([503, 'AUTHORIZATION_UNAVAILABLE']);
      expect(kindsOf(edge.owners.calls).at(-1)).toBe(customerAudience);
      expectPrivate(edge, exchange);
    }),
  );

  // Search priced no page here, so Pricing was never asked: this is no Pricing outage and stays a refusal.
  it.effect(
    'asks Search for one-unit Retail pricing independently of Guest and refuses a page Search did not price',
    () =>
      Effect.gen(function* missingRetailPricing() {
        const edge = yield* makeEdge(Effect.void, 8);
        const { answers, calls, compositionRevision } = edge.owners;
        answers.search = productAnswer('search.list', productHit);
        const guest = yield* edge.send('search.list', { body: questionOf('search.list', canary) });
        expect(guest.status).toBe(200);
        calls.length = 0;
        const answer = yield* edge.send('search.list', { body: pricedBody, headers: signedHeaders });
        const called = kindsOf(calls);
        expect(called.slice(0, 5)).toEqual(['storefront-registry', 'registry', 'session', customerAudience, 'proof']);
        // One Search, beside it at most the storefront's purchasing context, and never Pricing.
        expect(called.slice(5).filter((kind) => kind !== customerAudience && kind !== 'read')).toEqual([
          searchAudience,
          'search',
        ]);
        expectRetailHops(calls, compositionRevision, {}, discoveryProof, 'one_unit');
        for (const { headers, url } of calls) {
          expect(headerOf(headers, 'x-ontos-storefront-search-read')).toBeUndefined();
          expect(JSON.stringify([headers, url])).not.toContain(discoveryProof);
        }
        expect([answer.status, problemCode(answer.text)]).toEqual([503, 'CUSTOMER_DATA_UNAVAILABLE']);
        expect(answer.text).not.toContain(productId);
        expect(answer.text).not.toContain('Drill');
        expect(recordsOf(edge.logs).at(-1)).toMatchObject({ outcomeCode: 'CUSTOMER_DATA_UNAVAILABLE' });
        expectPrivate(edge, answer);
      }),
  );

  it.effect('requires a customer session before requesting one-unit Retail pricing', () =>
    Effect.gen(function* pricedSessionRequired() {
      const edge = yield* makeEdge();
      const answer = yield* edge.send('search.list', { body: pricedBody });
      expect([answer.status, problemCode(answer.text)]).toEqual([401, 'CUSTOMER_SESSION_REQUIRED']);
      expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry']);
      expectPrivate(edge, answer);
    }),
  );

  it.effect('refuses a missing, invalid or revoked session and never switches to Guest', () =>
    Effect.gen(function* sessionRequired() {
      const edge = yield* makeEdge();
      const missing = yield* edge.send('search.list', { body: retailBody });
      expect([missing.status, problemCode(missing.text)]).toEqual([401, 'CUSTOMER_SESSION_REQUIRED']);
      expect(headerOf(missing.headers, 'www-authenticate')).toBe('OntosCustomerSession');
      const invalid = yield* edge.send('search.list', {
        body: retailBody,
        headers: { 'ontos-customer-session': 'fake' },
      });
      edge.owners.answers.session = 'anonymous';
      const revoked = yield* edge.send('search.list', retailRequest);
      for (const refused of [invalid, revoked]) {
        expect([refused.status, problemCode(refused.text)]).toEqual([401, 'CUSTOMER_SESSION_INVALID']);
        expectPrivate(edge, refused);
      }
      expect(kindsOf(edge.owners.calls)).toEqual([
        'storefront-registry',
        'registry',
        'storefront-registry',
        'registry',
        'storefront-registry',
        'registry',
        'session',
      ]);
    }),
  );

  it.effect(
    'refuses partial selectors, caller claims, private scopes and unsupported operations before either owner is delegated',
    () =>
      Effect.gen(function* invalidSelection() {
        const edge = yield* makeEdge();
        const invalidBodies = [
          ...[
            null,
            {},
            { marketId: retail.marketId },
            { retailProfileId: retail.retailProfileId },
            { ...retail, marketId: ' ' },
            { ...retail, retailProfileId: 'not-an-id' },
            { ...retail, discoveryProof },
            { ...retail, principalId },
            { ...retail, visibility: 'PRIVATE' },
            { ...retail, counterpartyId: productId },
          ].map((selection) => ({ ...retailBody, retail: selection })),
          { ...retailBody, tenantId: foreignTenant },
          { ...retailBody, discoveryProof },
          { ...retailBody, price: true },
          { ...retailBody, retail: { ...retail, pricing: 'bulk' } },
          { ...pricedBody, cursor: 'next-page' },
        ];
        for (const body of invalidBodies) {
          const answer = yield* edge.send('search.list', { body, headers: signedHeaders });
          expect([answer.status, problemCode(answer.text)]).toEqual([400, 'REQUEST_INVALID']);
        }
        // Only a listing prices: a Full Search or suggestions asking for the customer's prices is no question here.
        for (const route of ['search.full', 'search.suggestions'] as const) {
          const answer = yield* edge.send(route, {
            body: { locale, query: canary, retail: { ...retail, pricing: 'one_unit' } },
            headers: signedHeaders,
          });
          expect([answer.status, problemCode(answer.text)]).toEqual([400, 'REQUEST_INVALID']);
        }
        const b2b = yield* edge.send('search.list', {
          body: retailBody,
          headers: { ...signedHeaders, 'ontos-channel': 'B2B' },
        });
        expect([b2b.status, problemCode(b2b.text)]).toEqual([403, 'STOREFRONT_CHANNEL_FORBIDDEN']);
        expect(
          edge.owners.calls.filter(({ audience }) => audience === searchAudience || audience === customerAudience),
        ).toEqual([]);
        expectPrivate(edge, b2b);
      }),
  );

  it.effect(
    'ends at Customer Context on denial, outage, invalid proof or expiry, including after a successful page',
    () =>
      Effect.gen(function* proofRequired() {
        const edge = yield* makeEdge();
        expect((yield* edge.send('search.list', retailRequest)).status).toBe(200);
        for (const proof of [
          { outcome: 'DENIED' },
          { outcome: 'UNAVAILABLE', retryable: true },
          { ...issued, discoveryProof: 'malformed' },
          { ...issued, expiresAt: new Date(frozenMillis).toISOString() },
          { ...issued, principalId },
          'network failure',
        ] as const) {
          edge.owners.calls.length = 0;
          edge.owners.answers.proof = proof;
          const answer = yield* edge.send('search.list', {
            body: { ...retailBody, cursor: 'next-page' },
            headers: signedHeaders,
          });
          const denied = proof !== 'network failure' && proof.outcome === 'DENIED';
          expect([answer.status, problemCode(answer.text)]).toEqual(
            denied ? [403, 'PROFILE_ACCESS_DENIED'] : [503, 'CUSTOMER_DATA_UNAVAILABLE'],
          );
          expect(kindsOf(edge.owners.calls)).toEqual([
            'storefront-registry',
            'registry',
            'session',
            customerAudience,
            'proof',
          ]);
          expect(recordsOf(edge.logs).at(-1)).toMatchObject({
            failedOwner: customerAudience,
            ownerCapability: 'commerce.customer-context.api.issue-storefront-discovery-proof',
          });
          expectPrivate(edge, answer);
        }
      }),
  );

  it.effect('does not send a proof across releases or retry a failed Search as Guest', () =>
    Effect.gen(function* signedInFailure() {
      const edge = yield* makeEdge();
      for (const audience of [customerAudience, searchAudience]) {
        edge.owners.calls.length = 0;
        edge.owners.answers.wrongRelease = audience;
        const answer = yield* edge.send('search.list', retailRequest);
        expect([answer.status, problemCode(answer.text)]).toEqual([503, 'AUTHORIZATION_UNAVAILABLE']);
        expect(kindsOf(edge.owners.calls).at(-1)).toBe(audience);
      }
      delete edge.owners.answers.wrongRelease;
      edge.owners.calls.length = 0;
      edge.owners.answers.search = 'network failure';
      const failed = yield* edge.send('search.list', retailRequest);
      expect([failed.status, problemCode(failed.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
      expect(edge.owners.calls.filter(({ kind }) => kind === 'search')).toHaveLength(1);
      expectPrivate(edge, failed);
    }),
  );

  it.effect.each(['unpriced', 'priced'] as const)(
    "answers only Search's typed denial of the profile as the shopper's; its 403 stays the storefront's (%s)",
    (listing) =>
      Effect.gen(function* listingRefusals() {
        const edge = yield* makeEdge(Effect.void, 8);
        const body = listing === 'priced' ? pricedBody : retailBody;
        for (const [answer, expected] of [
          [selectionDenied('search.list'), [403, 'PROFILE_ACCESS_DENIED']],
          [{ body: declaredProblem('search.list', 403), status: 403 }, [403, 'STOREFRONT_NOT_PERMITTED']],
        ] as const) {
          edge.owners.calls.length = 0;
          edge.owners.answers.search = answer;
          const refused = yield* edge.send('search.list', { body, headers: signedHeaders });
          expect([refused.status, problemCode(refused.text)]).toEqual(expected);
          // Refused once and never asked again, as the shopper or as a Guest.
          expect(edge.owners.calls.filter(({ kind }) => kind === 'search')).toHaveLength(1);
          expect(refused.text).not.toContain(productId);
          expectPrivate(edge, refused);
        }
      }),
  );
});

/** Pricing's own declared problem, as its published contract encodes it. */
const pricingProblem = (status: 403 | 503, retryAfterSeconds?: number): Schema.JsonObject => {
  const problem = { detail: 'Refused by Pricing', status, title: 'Refused', type: 'about:blank' };
  if (retryAfterSeconds !== undefined) {
    // Pricing states a delay for its outage, as the Shell's problems do in their body.
    return { _tag: 'CurrentPricingAlternativesUnavailableProblem', ...problem, retryable: true, retryAfterSeconds };
  }
  return decodeJsonObject(
    status === 403
      ? Schema.encodeUnknownSync(CurrentPricingAlternativesForbiddenProblemSchema)({
          ...problem,
          _tag: 'CurrentPricingAlternativesForbiddenProblem',
        })
      : Schema.encodeUnknownSync(CurrentPricingAlternativesUnavailableProblemSchema)({
          ...problem,
          _tag: 'CurrentPricingAlternativesUnavailableProblem',
          retryable: true,
        }),
  );
};
const pricingDenied = failedRead({ body: pricingProblem(403), status: 403 });
// A refusal never repeats the delay Pricing stated for its outage.
const pricingOutage = failedRead({ body: pricingProblem(503, 30), headers: { 'retry-after': '30' }, status: 503 });
/** Pricing's answer naming an occurrence it was never asked for: possibly another customer's. */
const pricingMismatch = ({ prices }: ReturnType<typeof pricedListingScript>['prices']) => ({
  kind: 'verified',
  noApplicablePrice: [],
  prices: prices.map((price, index) =>
    index === 0 ? { ...price, occurrenceId: '99999999-9999-4999-8999-999999999999' } : price,
  ),
});
/** Shell's declared problem for the customer's Pricing grant. */
const shellProblem = (tag: string, status: number, refusal?: 'workload') => ({
  audience: 'pricing',
  body:
    refusal === undefined
      ? { _tag: tag, detail: 'Refused', status, title: 'Refused', type: 'about:blank' }
      : { _tag: tag, detail: 'Refused', refusal, status, title: 'Refused', type: 'about:blank' },
  status,
});
/** Pricing's declared problem of the customer or the question. */
const pricingOwnProblem = (tag: string, status: number) =>
  failedRead({ body: { _tag: tag, detail: 'No', status, title: 'No', type: 'about:blank' }, status });
/**
 * Every way Pricing alone can release no price, with the closed reason the operator's record states: refused, out,
 * unreachable, its own declared states. An answer that does not pair with the purchases is one more (`pricingMismatch`).
 */
const pricingFailures = [
  ['pricing_denied', pricingDenied],
  ['pricing_unavailable', pricingOutage],
  ['pricing_unavailable', failedRead('network failure')],
  ['pricing_unavailable', { kind: 'unavailable' }],
  ['pricing_incomplete', { kind: 'incomplete' }],
] as const;

/** An answer as a client compares two of them: everything but the identity of the request itself. */
const comparable = ({
  headers,
  status,
  text,
}: {
  readonly headers: readonly (readonly [string, string])[];
  readonly status: number;
  readonly text: string;
}) => {
  const { correlationId: _request, ...body } = decodeJsonObject(JSON.parse(text));
  return { body, headers: headers.filter(([name]) => name !== 'x-correlation-id'), status };
};

/** Customer Context's display purchasing context of the Market, as it issues it to the storefront for this request. */
const displayContext = (contextRef: string) => {
  const guest = {
    guestEvidenceRef: 'ccc:display-only:no-owner-evidence:nonce',
    guestSessionRef: 'ccc:display-only:no-guest-session:nonce',
    kind: 'GUEST',
  };
  return {
    accessDecision: { decisionRef: 'ccc:display-only:access:anonymous-not-owner-verified', decisionRevision: 'nonce' },
    actor: guest,
    commercialSettingsDecision: {
      decisionRef: 'ccc:display-only:commercial-settings:not-an-owner-decision',
      decisionRevision: 'nonce',
    },
    contextRef,
    contextRevision: '1',
    currencyResolution: {
      currencyCode: 'CZK',
      resolutionRef: 'ccc:display-only:currency:decided-when-issued',
      resolutionRevision: '1',
    },
    subject: guest,
  };
};

/**
 * One priced listing of the bare Variant and its package that also asks stock (#1767 §D.3, §D.4): Search names the
 * Variant's stock roster from the priced roster under its price policy, and Availability answers the Variant's stock
 * last, in the Market context the pricing already issued.
 */
const stockedPricedScript = (
  metricScope: 'MATCHING_SELECTIONS' | 'PRODUCT_LEVEL',
  state: 'IN_STOCK' | 'OUT_OF_STOCK',
  renewal?: Parameters<typeof pricedListingScript>[0],
) => {
  const priced = pricedListingScript(renewal);
  const { market, marketId, operationTime, wire } = priced;
  const stock = {
    products: [{ productRef: wire.productRef, variants: [{ unitRef: wire.unitRef, variantRef: wire.variantRef }] }],
    state: 'named',
  };
  const stocked = ({ products, ...page }: typeof priced.original) => ({
    ...page,
    metricScope,
    products: { ...products, stock },
  });
  const availability = {
    evaluatedAt: operationTime,
    items: [
      {
        available: { amount: state === 'IN_STOCK' ? '3' : '0', unitRef: wire.unitRef },
        selection: { productRef: wire.productRef, variantRef: wire.variantRef },
        state,
        unitRef: wire.unitRef,
      },
    ],
    purchasingContext: {
      contextRef: 'market',
      contextRevision: '1',
      dimensions: { ownerRef: 'market', ownerRevisionRef: '1', storefrontRef: 'shop-a' },
      scope: { channelId: 'B2C', legalEntityId: priced.sellingLegalEntityId, marketId, tenantId },
      verificationRef: 'ccc:display-only:verification:nonce',
    },
  };
  const reads: ListingRead[] = [
    issued,
    stocked(priced.original),
    { ...market, purchasingContext: displayContext('market') },
    priced.customerContext,
    priced.prices,
    { ...issued, discoveryProof: continuationProof },
    stocked(priced.renewed),
    availability,
  ];
  const body = { ...priced.body, filters: { stock: { inStock: true } }, stock: { marketId } };
  return { ...priced, availability, body, reads, stocked };
};

/** The whole edge for one customer's priced listings, each read of every owner scripted per question. */
const pricedEdge = Effect.fnUntraced(function* pricedEdge(listingDeadline: number = deadlineFor('search.list')) {
  const edge = yield* makeEdge(Effect.void, 8, listingDeadline);
  const listing = pricedListingScript();
  const ask = Effect.fnUntraced(function* ask(
    reads: readonly ListingRead[],
    body: Schema.JsonObject = listing.body,
    refusedGrant?: string,
  ) {
    edge.owners.calls.length = 0;
    edge.owners.answers.listingReads = [...reads];
    if (refusedGrant === undefined) {
      delete edge.owners.answers.failedExchange;
    } else {
      edge.owners.answers.failedExchange = refusedGrant;
    }
    const answer = yield* edge.send('search.list', { body, headers: signedHeaders });
    expectPrivate(edge, answer, [
      'grant-',
      listing.buyerId,
      '12.50',
      ...listing.handoffs.map(({ evidence }) => evidence.membership.attestationId),
    ]);
    const logged = edge.logs.findLast(({ message }) => message === 'Commerce storefront request');
    return { answer, called: kindsOf(edge.owners.calls), level: logged?.level, record: logged?.annotations };
  });
  return { ask, edge, listing };
});

it.effect('refuses 25 visible matches before Pricing, even if a range might leave one (#1696)', () =>
  Effect.gen(function* oversizedPriceQuestion() {
    const { ask, listing } = yield* pricedEdge();
    const products = {
      hits: Array.from({ length: 24 }, (_, index) => ({
        ...productHit,
        identity: { kind: 'product', productRef: catalogRef('product', listing.wire.id(100 + index)) },
      })),
      next: 'more',
      total: { kind: 'exact', value: 25 },
    };
    for (const question of [
      { sort: 'PRICE_ASC' },
      { sort: 'PRICE_DESC' },
      { filters: { price: { max: '1' } } },
      {},
    ] as const) {
      const page = {
        ...searchOffer,
        appliedSort: 'sort' in question ? question.sort : 'RELEVANCE',
        products,
        state: 'results',
      };
      const { answer, called } = yield* ask([issued, page], { ...listing.body, ...question });
      expect([answer.status, problemCode(answer.text)]).toEqual([413, 'REQUEST_TOO_LARGE']);
      expect(JSON.parse(answer.text)).not.toHaveProperty('items');
      expect(called.filter((kind) => kind === searchAudience)).toHaveLength(1);
      expect(called).not.toContain('pricing');
    }
  }),
);

/** One released display price of the stocked script's Variant. */
const stockedDisplay = ({ operationTime, wire }: ReturnType<typeof stockedPricedScript>, amount: string) => ({
  amount,
  authority: 'DISPLAY_ONLY',
  currencyCode: 'CZK',
  evaluatedAt: operationTime,
  outcome: 'PRICED',
  quantity: '1',
  taxBasis: 'PRE_TAX',
  unitId: wire.unitRef.resourceId,
  variantId: wire.variantRef.resourceId,
});

/** A Brand as Search names a facet value. */
const brandValue = (resourceId: string) => ({ brandRef: catalogRef('brand', resourceId), kind: 'brand' });

/**
 * One priced question with a range up to 20 Kč, facets and the Price facet: the Drill shows its Variant at 12.50 and
 * its package at 25.75. Search names, per Brand, the Drill's selections under that Brand added: Brand 1 matches the
 * bare Variant, Brand 2 only the package, as a Brand of one Variant can.
 */
const rangedScript = (metricScope: 'MATCHING_SELECTIONS' | 'PRODUCT_LEVEL', named: boolean) => {
  const priced = pricedListingScript('faceted');
  const { original, wire } = priced;
  const [bare, pack] = original.retailPricing.priceCohorts[0]?.selections ?? [];
  assert(bare !== undefined && pack !== undefined);
  const selections = (...chosen: readonly Schema.Json[]) => [{ productRef: wire.productRef, selections: chosen }];
  const metricFacets = [
    {
      key: { kind: 'brand' },
      state: 'evaluated',
      values: [
        { products: selections(bare), value: brandValue(brandId) },
        {
          products: metricScope === 'PRODUCT_LEVEL' ? selections(bare, pack) : selections(pack),
          value: brandValue(secondProductId),
        },
      ],
    },
  ];
  const first = { ...original, metricScope, ...(named ? { metricFacets } : undefined) };
  const reads = priced.reads(priced.prices, first);
  const renewedIndex = reads.length - 1;
  reads[renewedIndex] = { ...priced.renewed, metricScope };
  const body = { ...priced.body, filters: { price: { max: '20' } } };
  return { ...priced, body, reads };
};

const bounds = (wire: ReturnType<typeof pricedListingScript>['wire']) => ({
  currencyCode: 'CZK',
  key: { kind: 'price' },
  kind: 'range',
  max: '12.50',
  min: '12.50',
  unitId: wire.unitRef.resourceId,
});

describe('Retail priced listing: facet counts under a price range (#1685 E3-F15, #1767 I4-F07, #1768 I5-F06)', () => {
  const ask = Effect.fnUntraced(function* ask(script: ReturnType<typeof rangedScript>) {
    const edge = yield* makeEdge(Effect.void, 8);
    edge.owners.answers.listingReads = [...script.reads];
    const answer = yield* edge.send('search.list', { body: script.body, headers: signedHeaders });
    expect(answer.status).toBe(200);
    const questions = edge.owners.calls
      .filter(({ kind, url }) => kind === 'read' && url.includes('storefront-product-search'))
      .map(({ body }) => JSON.parse(body));
    return { answer: JSON.parse(answer.text), questions };
  });
  it.effect('counts each Brand by its own hypothetical answer under the same minimum and range, never the page', () =>
    Effect.gen(function* rangedCounts() {
      const script = rangedScript('MATCHING_SELECTIONS', true);
      const { answer, questions } = yield* ask(script);
      // Only the first observation asks the hypotheses; the renewal confirms the same page.
      expect(questions).toMatchObject([{ facets: 'include', metricFacets: 'evaluate' }, { facets: 'include' }]);
      expect(questions[1]).not.toHaveProperty('metricFacets');
      // Brand 2 would hold the Drill by its package alone, at 25.75: outside the range, though the page's Drill is in it.
      expect(answer).toMatchObject({
        facets: {
          items: [
            { key: { kind: 'brand' }, kind: 'values', values: [{ count: 1, value: { brandId, kind: 'brand' } }] },
            bounds(script.wire),
          ],
          state: 'ready',
        },
        items: [{ productId: script.wire.productRef.resourceId }],
        total: 1,
      });
      expect(answer.facets).not.toHaveProperty('uncounted');
    }),
  );

  it.effect('counts by the whole Product under PRODUCT_LEVEL, and states no count Search did not name', () =>
    Effect.gen(function* policyCounts() {
      const productLevel = yield* ask(rangedScript('PRODUCT_LEVEL', true));
      expect(productLevel.answer.facets.items[0]).toStrictEqual({
        key: { kind: 'brand' },
        kind: 'values',
        values: [
          { count: 1, value: { brandId, kind: 'brand' } },
          { count: 1, value: { brandId: secondProductId, kind: 'brand' } },
        ],
      });
      expect(productLevel.answer.metricScope).toBe('PRODUCT_LEVEL');
      // Without hypotheses the range keeps its Products but states no count: never Search's unranged ones.
      const unnamed = yield* ask(rangedScript('MATCHING_SELECTIONS', false));
      expect(unnamed.answer).toMatchObject({ facets: { state: 'unavailable' }, total: 1 });
    }),
  );
});

describe('Retail priced listing beside stock (#1687, #1767 §D.3, §D.4)', () => {
  /** The public answer of one priced and stocked question, and the owners it asked after the boundary. */
  const askStocked = Effect.fnUntraced(function* askStocked(
    script: Pick<ReturnType<typeof stockedPricedScript>, 'reads'> & { readonly body: Schema.JsonObject },
  ) {
    const edge = yield* makeEdge(Effect.void, 9);
    edge.owners.answers.listingReads = [...script.reads];
    const answer = yield* edge.send('search.list', { body: script.body, headers: signedHeaders });
    expectPrivate(edge, answer);
    return { answer, called: kindsOf(edge.owners.calls) };
  });
  it.effect('refuses a priced question with stock below nine owner attempts, before any owner is asked', () =>
    Effect.gen(function* stockBudget() {
      const edge = yield* makeEdge(Effect.void, 8);
      const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
      edge.owners.answers.listingReads = [...script.reads];
      const refused = yield* edge.send('search.list', { body: script.body, headers: signedHeaders });
      expect([refused.status, problemCode(refused.text)]).toEqual([503, 'STOREFRONT_CONFIGURATION_UNAVAILABLE']);
      expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry', 'session']);
    }),
  );

  it.effect('filters by stock before price: a matching package never passes, so only its Variant shows a price', () =>
    Effect.gen(function* matchingStock() {
      const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
      const { answer, called } = yield* askStocked(script);
      expect(answer.status).toBe(200);
      // Availability is asked once, after Pricing, in the Market context the pricing issued: never a second context.
      expect(called.toSorted()).toEqual(
        [
          'storefront-registry',
          'registry',
          'session',
          ...[
            customerAudience,
            searchAudience,
            customerAudience,
            customerAudience,
            'pricing',
            customerAudience,
            searchAudience,
            'availability',
          ].flatMap((audience) => [audience, 'read']),
        ].toSorted(),
      );
      expect(called.indexOf('availability')).toBeGreaterThan(called.indexOf('pricing'));
      const { wire } = script;
      expect(JSON.parse(answer.text)).toStrictEqual({
        items: [
          {
            ...publicProduct,
            prices: [stockedDisplay(script, '12.50')],
            productId: wire.productRef.resourceId,
            stock: {
              state: 'IN_STOCK',
              variants: [
                {
                  available: { amount: '3', unitId: wire.unitRef.resourceId },
                  state: 'IN_STOCK',
                  variantId: wire.variantRef.resourceId,
                },
              ],
            },
          },
        ],
        metricScope: 'MATCHING_SELECTIONS',
        sort: 'RELEVANCE',
        sorts: pricedOffer.sorts,
        state: 'results',
        total: 1,
      });
    }),
  );

  it.effect.each(['available', 'stalled', 'shorter lease'] as const)(
    'ends stock begun beside a slow renewal at the cutoff the renewal left, reserving the answer once (%s)',
    (outcome) =>
      Effect.gen(function* lateRenewal() {
        const edge = yield* makeEdge(Effect.void, 9, 10_000);
        const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
        const reached = yield* Deferred.make<boolean>();
        const resume = Promise.withResolvers<boolean>();
        edge.owners.answers.renewalPause = { reached, resume };
        const availability = yield* Deferred.make<boolean>();
        const lease =
          outcome === 'shorter lease'
            ? new Date(frozenMillis + 9000).toISOString()
            : script.renewed.retailPricing.validUntil;
        edge.owners.answers.gates = new Map([
          [
            7,
            { reached: availability, resume: { ...Promise.withResolvers<boolean>(), promise: Promise.resolve(true) } },
          ],
        ]);
        edge.owners.answers.listingReads = [
          ...script.reads.slice(0, -2),
          script.stocked({ ...script.renewed, retailPricing: { ...script.renewed.retailPricing, validUntil: lease } }),
          outcome === 'available' ? script.availability : failedRead('no answer'),
        ];
        const request = yield* Effect.forkChild(
          edge.send('search.list', { body: script.body, headers: signedHeaders }),
        );
        yield* Deferred.await(reached);
        // Stock is asked while the renewed Search has not answered, with the time the priced answer has left.
        yield* Deferred.await(availability);
        const call = edge.owners.calls.find(({ url }) => readNameOf(url) === 'current-availability-set');
        expect(headerOf(call?.headers ?? [], 'x-ontos-deadline-ms')).toBe('9750');
        yield* TestClock.adjust(8000);
        resume.resolve(true);
        if (outcome !== 'available') {
          const remaining = outcome === 'shorter lease' ? 750 : 1750;
          // The renewal's answer is received at 8000 ms before the clock moves on.
          yield* TestClock.withLive(Effect.sleep(50));
          yield* TestClock.adjust(remaining - 1);
          expect(call?.signal.aborted).toBe(false);
          yield* TestClock.adjust(1);
        }
        const answer = yield* Fiber.join(request);
        if (outcome === 'available') {
          expect(answer.status).toBe(200);
          expect(JSON.parse(answer.text)).toMatchObject({ items: [{ stock: { state: 'IN_STOCK' } }] });
        } else {
          expect(call?.signal.aborted).toBe(true);
          expect(recordsOf(edge.logs).at(-1)?.['latencyMillis']).toBe(outcome === 'shorter lease' ? 8750 : 9750);
          expect([answer.status, problemCode(answer.text)]).toEqual([503, 'PRODUCT_DATA_UNAVAILABLE']);
        }
      }),
  );

  it.effect('keeps every price of a Product with a Variant in stock at Product level, and states that policy', () =>
    Effect.gen(function* productLevelStock() {
      const script = stockedPricedScript('PRODUCT_LEVEL', 'IN_STOCK');
      const { answer } = yield* askStocked(script);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({
        items: [
          {
            prices: [
              stockedDisplay(script, '12.50'),
              { ...stockedDisplay(script, '25.75'), packageId: script.wire.optionRef.resourceId },
            ],
            stock: { state: 'IN_STOCK' },
          },
        ],
        metricScope: 'PRODUCT_LEVEL',
        total: 1,
      });
    }),
  );

  it.effect('refuses a renewed observation naming other stocked Variants than the one the prices bracket', () =>
    Effect.gen(function* movedRoster() {
      const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
      const renewed = script.stocked(script.renewed);
      const moved = {
        ...renewed,
        products: {
          ...renewed.products,
          stock: { products: [{ productRef: script.wire.productRef, variants: [] }], state: 'named' },
        },
      };
      const edge = yield* makeEdge(Effect.void, 9);
      edge.owners.answers.listingReads = script.reads.map((read, index) => (index === 6 ? moved : read));
      const refused = yield* edge.send('search.list', { body: script.body, headers: signedHeaders });
      // Stock begun for a page the renewal does not confirm is never answered.
      expect([refused.status, problemCode(refused.text)]).toEqual([503, 'CUSTOMER_DATA_UNAVAILABLE']);
      expect(refused.text).not.toContain('IN_STOCK');
    }),
  );

  it.effect('counts in_stock as the answer with inStock added under the range, never from the returned page', () =>
    Effect.gen(function* inStockUnderRange() {
      for (const [metricScope, count] of [
        ['MATCHING_SELECTIONS', 0],
        ['PRODUCT_LEVEL', 1],
      ] as const) {
        const script = stockedPricedScript(metricScope, 'IN_STOCK', 'faceted');
        // Here the package is the cheaper choice, 12.50, and the bare Variant in stock costs 25.75.
        const prices = {
          ...script.prices,
          prices: script.prices.prices.map((price) => ({
            ...price,
            amount: price.amount === '12.50' ? '25.75' : '12.50',
          })),
        };
        const reads = script.reads.map((read, index): ListingRead => {
          if (read === script.prices) {
            return prices;
          }
          // Search names the hypotheses of the first observation; this storefront counts no other group.
          return index === 1 ? { ...script.stocked(script.original), metricFacets: [] } : read;
        });
        const body = { ...script.body, facets: true, filters: { price: { max: '20' } } };
        const { answer } = yield* askStocked({ ...script, body, reads });
        expect(answer.status).toBe(200);
        const listed = JSON.parse(answer.text);
        // The Drill is in the range by its package and in stock by its bare Variant.
        expect(listed).toMatchObject({ items: [{ stock: { state: 'IN_STOCK' } }], metricScope, total: 1 });
        // With inStock added, a matching Drill keeps only its bare Variant, at 25.75: outside the range. At Product
        // level it keeps every price and its minimum.
        expect(listed.facets.items).toContainEqual({ count, key: { kind: 'stock' }, kind: 'in_stock' });
      }
    }),
  );

  it.effect('answers no Product whose Variants are all out of stock, under either policy', () =>
    Effect.gen(function* outOfStock() {
      for (const metricScope of ['MATCHING_SELECTIONS', 'PRODUCT_LEVEL'] as const) {
        const { answer } = yield* askStocked(stockedPricedScript(metricScope, 'OUT_OF_STOCK'));
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.text)).toMatchObject({ items: [], metricScope, total: 0 });
      }
    }),
  );
});

/** Shell throttling the storefront workload's exchange for one owner, with a delay. */
const throttledExchange = (audience: string) => ({
  actor: 'workload' as const,
  audience,
  body: {
    _tag: 'GatewayRateLimitedProblem',
    detail: 'Slow down',
    retryAfterSeconds: 7,
    status: 429,
    title: 'Too many requests',
    type: 'about:blank',
  },
  status: 429,
});

const makeGate = Effect.gen(function* listingGate() {
  return { reached: yield* Deferred.make<boolean>(), resume: Promise.withResolvers<boolean>() };
});

describe('Retail priced listing: reads that run side by side', () => {
  /** The proof, first Search, contexts, Pricing, renewed proof and Search, and stock, by their step. */
  const step = { context: 2, customer: 3, renewedProof: 5, renewedSearch: 6, search: 1, stock: 7 } as const;

  interface Question {
    readonly body: Schema.JsonObject;
    readonly problem?: OwnerAnswers['exchangeProblem'];
    readonly reads: readonly ListingRead[];
  }
  /**
   * One question whose step `held` answers only once `beside` reached its owner, or, without `beside`, once everything
   * else that can run has run.
   */
  const askHeld = Effect.fnUntraced(function* askHeld(
    { body, problem, reads }: Question,
    held: number,
    beside?: number,
  ) {
    const edge = yield* makeEdge(Effect.void, 9);
    const { answers, calls } = edge.owners;
    const holding = yield* makeGate;
    const running = yield* makeGate;
    running.resume.resolve(true);
    answers.listingReads = [...reads];
    answers.gates = new Map([[held, holding], ...(beside === undefined ? [] : [[beside, running] as const])]);
    if (problem !== undefined) {
      answers.exchangeProblem = problem;
    }
    const request = yield* Effect.forkChild(edge.send('search.list', { body, headers: signedHeaders }));
    yield* Deferred.await(holding.reached);
    if (beside !== undefined) {
      yield* Deferred.await(running.reached);
    }
    yield* TestClock.withLive(Effect.sleep(20));
    const besideHeld = calls.filter(({ kind }) => kind === 'read').map(({ url }) => readNameOf(url));
    holding.resume.resolve(true);
    const answer = yield* Fiber.join(request);
    expectPrivate(edge, answer);
    return { answer, besideHeld, calls, record: recordsOf(edge.logs).at(-1) };
  });

  it.effect('reads both purchasing contexts while the first Search runs, and Pricing only after it', () =>
    Effect.gen(function* contextsBesideSearch() {
      const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
      const { answer, besideHeld, calls } = yield* askHeld(script, step.search, step.customer);
      expect(besideHeld).toHaveLength(4);
      expect(new Set(besideHeld)).toEqual(new Set(listingSteps.slice(0, 4)));
      expect(answer.status).toBe(200);
      expect(calls.filter(({ kind }) => kind === 'read')).toHaveLength(8);
    }),
  );

  it.effect.each([
    ['denied', 403, 'PROFILE_ACCESS_DENIED'],
    ['outage', 503, 'SEARCH_UNAVAILABLE'],
    ['tooMany', 413, 'REQUEST_TOO_LARGE'],
    ['empty', 200, undefined],
  ] as const)(
    'takes the first Search answer alone, whatever became of the contexts beside it (%s)',
    ([kind, status, code]) =>
      Effect.gen(function* droppedContexts() {
        const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
        const { retailPricing: _priced, ...unpricedPage } = script.stocked(script.original);
        const empty = {
          ...unpricedPage,
          products: { hits: [], stock: { products: [], state: 'named' }, total: { kind: 'exact', value: 0 } },
        };
        const denied = failedRead({
          body: decodeJsonObject(
            Schema.encodeUnknownSync(StorefrontProductSearchDomainPolicyProblemSchema)({
              _tag: 'StorefrontProductSearchDomainPolicyProblem',
              detail: 'Refused by Commerce Search',
              reasonCode: 'SIGNED_IN_SELECTION_DENIED',
              status: 422,
              title: 'Selection denied',
              type: 'about:blank',
            }),
          ),
          status: 422,
        });
        const outage = failedRead({ body: declaredProblem('search.list', 503), status: 503 });
        const tooMany = { ...unpricedPage, retailPricingDeclined: 'TOO_MANY_SELECTIONS' };
        const searched = { denied, empty, outage, tooMany }[kind];
        const withContexts = (market: ListingRead, customer: ListingRead) => ({
          ...script,
          reads: script.reads.map((read, index): ListingRead => {
            if (index === step.search) {
              return searched;
            }
            if (index === step.context) {
              return market;
            }
            return index === step.customer ? customer : read;
          }),
        });
        const healthy = withContexts(script.market, script.customerContext);
        const observed = [];
        for (const [question, beside] of [
          [healthy, step.customer],
          [withContexts(script.market, { outcome: 'PROFILE_NOT_AVAILABLE' }), step.customer],
          [withContexts({ outcome: 'PRICING_CURRENCY_SUPPORT_UNAVAILABLE' }, script.customerContext), step.context],
          [withContexts(failedRead('network failure'), script.customerContext), step.context],
          [withContexts(failedRead('no answer'), script.customerContext), step.context],
          [{ ...healthy, problem: throttledExchange(customerAudience) }, undefined],
        ] as const) {
          const { answer, calls, record } = yield* askHeld(question, step.search, beside);
          expect(kindsOf(calls)).not.toContain('pricing');
          expect(kindsOf(calls)).not.toContain('availability');
          expect(headerOf(answer.headers, 'retry-after')).toBeUndefined();
          observed.push({
            ...comparable(answer),
            failedOwner: record?.['failedOwner'],
            outcomeCode: record?.['outcomeCode'],
            partialReason: record?.['partialReason'],
          });
        }
        const [expected, ...others] = observed;
        expect(expected?.status).toBe(status);
        if (code !== undefined) {
          expect(expected?.body).toMatchObject({ code });
        }
        for (const other of others) {
          expect(other).toStrictEqual(expected);
        }
      }),
  );

  it.effect('abandons a context still unanswered when Search decides the request', () =>
    Effect.gen(function* abandonedContext() {
      const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
      const reads = script.reads.map((read, index): ListingRead => {
        if (index === step.search) {
          return failedRead('network failure');
        }
        return index === step.context ? failedRead('no answer') : read;
      });
      const { answer, calls } = yield* askHeld({ ...script, reads }, step.search, step.context);
      expect([answer.status, problemCode(answer.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
      const context = calls.find(({ url }) => readNameOf(url) === 'storefront-purchasing-context');
      expect(context?.signal.aborted).toBe(true);
    }),
  );

  it.effect('reads stock while the renewed Search runs, once and only after Pricing released its prices', () =>
    Effect.gen(function* stockBesideRenewal() {
      const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
      const { answer, besideHeld, calls } = yield* askHeld(script, step.renewedSearch, step.stock);
      expect(besideHeld).toContain('current-availability-set');
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({ items: [{ stock: { state: 'IN_STOCK' } }], total: 1 });
      const names = calls.filter(({ kind }) => kind === 'read').map(({ url }) => readNameOf(url));
      expect(names.filter((name) => name === 'current-availability-set')).toHaveLength(1);
      expect(names.indexOf('current-availability-set')).toBeGreaterThan(names.indexOf('current-pricing-alternatives'));
    }),
  );

  it.effect.each([
    // The Product is no longer disclosed, Search is out, or the profile is no longer this customer's.
    ['hidden', step.renewedSearch, 503, 'CUSTOMER_DATA_UNAVAILABLE'],
    ['outage', step.renewedSearch, 503, 'SEARCH_UNAVAILABLE'],
    ['denied', step.renewedProof, 403, 'PROFILE_ACCESS_DENIED'],
  ] as const)(
    'withholds a page the renewal does not confirm identically for every stock beside it (%s)',
    ([kind, held, status, code]) =>
      Effect.gen(function* withheldStock() {
        const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
        const outOfStock = stockedPricedScript('MATCHING_SELECTIONS', 'OUT_OF_STOCK').availability;
        const { retailPricing: _priced, ...unpricedPage } = script.stocked(script.renewed);
        const hidden = {
          ...unpricedPage,
          products: { hits: [], stock: { products: [], state: 'named' }, total: { kind: 'exact', value: 0 } },
        };
        const outage = failedRead({ body: declaredProblem('search.list', 503), status: 503 });
        const recheck = { denied: { outcome: 'DENIED' }, hidden, outage }[kind];
        for (const filters of [{ stock: { inStock: true } }, {}]) {
          const observed = [];
          for (const [stock, beside, problem] of [
            [script.availability, step.stock, undefined],
            [outOfStock, step.stock, undefined],
            [failedRead('network failure'), step.stock, undefined],
            [failedRead('no answer'), step.stock, undefined],
            [script.availability, undefined, throttledExchange('availability')],
          ] as const) {
            const reads = script.reads.map((read, index): ListingRead => {
              if (index === held) {
                return recheck;
              }
              return index === step.stock ? stock : read;
            });
            const { answer, record } = yield* askHeld(
              { body: { ...script.body, filters }, reads, ...(problem === undefined ? undefined : { problem }) },
              held,
              beside,
            );
            for (const withheld of ['Drill', '12.50', 'IN_STOCK', 'OUT_OF_STOCK', script.wire.productRef.resourceId]) {
              expect(answer.text).not.toContain(withheld);
            }
            expect(headerOf(answer.headers, 'retry-after')).toBeUndefined();
            observed.push({ ...comparable(answer), failedOwner: record?.['failedOwner'] });
          }
          const [expected, ...others] = observed;
          expect(expected).toMatchObject({ body: { code }, status });
          for (const other of others) {
            expect(other).toStrictEqual(expected);
          }
        }
      }),
  );

  it.effect('states the stock failure and its delay once the renewal confirms the page', () =>
    Effect.gen(function* confirmedOutage() {
      const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
      const problem = throttledExchange('availability');
      const filtered = yield* askHeld({ ...script, problem }, step.renewedSearch);
      expect([filtered.answer.status, problemCode(filtered.answer.text)]).toEqual([503, 'PRODUCT_DATA_UNAVAILABLE']);
      expect(headerOf(filtered.answer.headers, 'retry-after')).toBe('7');
      const open = yield* askHeld({ ...script, body: { ...script.body, filters: {} }, problem }, step.renewedSearch);
      expect(open.answer.status).toBe(200);
      expect(JSON.parse(open.answer.text)).toMatchObject({
        items: [{ name: 'Drill' }],
        stock: { state: 'unavailable' },
      });
    }),
  );

  it.effect('asks no stock beside the renewal for a question it will refuse as too large', () =>
    Effect.gen(function* tooManyVariants() {
      const script = stockedPricedScript('MATCHING_SELECTIONS', 'IN_STOCK');
      const reads = script.reads.map((read, index): ListingRead => {
        if (index !== step.search && index !== step.renewedSearch) {
          return read;
        }
        const page = script.stocked(index === step.search ? script.original : script.renewed);
        return { ...page, products: { ...page.products, stock: { state: 'too_many' } } };
      });
      const { answer, calls } = yield* askHeld({ ...script, reads }, step.renewedSearch);
      expect([answer.status, problemCode(answer.text)]).toEqual([413, 'REQUEST_TOO_LARGE']);
      expect(kindsOf(calls)).not.toContain('availability');
    }),
  );
});

describe('Retail priced listing when Pricing alone releases no price', () => {
  it.effect('answers the verified page without prices, identically whether Pricing refused or failed', () =>
    Effect.gen(function* pricesUnavailable() {
      const { ask, listing } = yield* pricedEdge();
      const steps = ['storefront-registry', 'registry', 'session'];
      const texts = new Set<string>();
      for (const [partialReason, pricing] of pricingFailures) {
        const { answer, called, level, record } = yield* ask(listing.reads(pricing));
        expect(answer.status).toBe(200);
        // Search offered both price orders to the priced question; without released prices neither is offered.
        expect(JSON.parse(answer.text)).toStrictEqual({
          items: [{ ...publicProduct, productId: listing.wire.productRef.resourceId }],
          metricScope: 'MATCHING_SELECTIONS',
          pricing: { state: 'unavailable' },
          sort: 'RELEVANCE',
          sorts: searchOffer.sorts,
          state: 'results',
          total: 1,
        });
        // Never a renewed observation without prices to bracket, and never Pricing's delay.
        expect(called.toSorted()).toEqual(
          [
            ...steps,
            ...[customerAudience, searchAudience, customerAudience, customerAudience, 'pricing'].flatMap((audience) => [
              audience,
              'read',
            ]),
          ].toSorted(),
        );
        expect(called.slice(-2)).toEqual(['pricing', 'read']);
        expect(headerOf(answer.headers, 'retry-after')).toBeUndefined();
        // The operator learns why, as a closed reason: never a search word or an identifier.
        expect(record).toMatchObject({ outcomeClass: 'partial', outcomeCode: 'PARTIAL', partialReason, status: 200 });
        expect(level).toBe('INFO');
        expect(record).not.toHaveProperty('failedOwner');
        texts.add(answer.text);
      }
      // Shell issued no Pricing grant to this edge: Pricing's step failed, not the customer.
      const ungranted = yield* ask(listing.reads(listing.prices), listing.body, 'pricing');
      expect(ungranted.called.at(-1)).toBe('pricing');
      expect(ungranted.record).toMatchObject({ partialReason: 'pricing_grant_unavailable' });
      texts.add(ungranted.answer.text);
      // An answer for an occurrence never asked may be another customer's: the same page, and an error to alert on.
      const foreign = yield* ask(listing.reads(pricingMismatch(listing.prices)));
      expect(foreign.record).toMatchObject({ outcomeCode: 'PARTIAL', partialReason: 'pricing_mismatch' });
      expect(foreign.level).toBe('ERROR');
      texts.add(foreign.answer.text);
      expect(texts.size).toBe(1);
    }),
  );

  it.effect('answers a Pricing refusal and outage byte for byte, headers included, on every path', () =>
    Effect.gen(function* indistinguishable() {
      const { ask, listing } = yield* pricedEdge();
      const faceted = pricedListingScript('faceted');
      for (const [body, page] of [
        [listing.body, listing.original],
        [faceted.body, faceted.original],
        [
          { ...listing.body, sort: 'PRICE_ASC' },
          { ...listing.original, appliedSort: 'PRICE_ASC' },
        ],
        [{ ...listing.body, filters: { price: { max: '500', min: '150' } } }, listing.original],
      ] as const) {
        const answers = [];
        for (const pricing of [pricingDenied, pricingOutage, failedRead('network failure'), { kind: 'unavailable' }]) {
          const { answer } = yield* ask(listing.reads(pricing, page), body);
          expect(headerOf(answer.headers, 'retry-after')).toBeUndefined();
          answers.push(comparable(answer));
        }
        const [denied, ...others] = answers;
        for (const other of others) {
          expect(other).toStrictEqual(denied);
        }
      }
    }),
  );

  it.effect('refuses as before when Shell refuses the customer itself for Pricing, and degrades its own refusal', () =>
    Effect.gen(function* pricingGrant() {
      const { ask, edge, listing } = yield* pricedEdge();
      for (const [problem, status, code] of [
        [shellProblem('ExternalIdentityUnauthorizedProblem', 401), 401, 'STOREFRONT_AUTHENTICATION_FAILED'],
        [shellProblem('ExternalIdentityNotFoundProblem', 404), 403, 'PROFILE_ACCESS_DENIED'],
        [shellProblem('ExternalIdentityIneligibleProblem', 422), 403, 'PROFILE_ACCESS_DENIED'],
        [shellProblem('ExternalIdentityForbiddenProblem', 403), 403, 'PROFILE_ACCESS_DENIED'],
      ] as const) {
        edge.owners.answers.exchangeProblem = problem;
        const { answer, called } = yield* ask(listing.reads(listing.prices));
        expect([answer.status, problemCode(answer.text)]).toEqual([status, code]);
        expect(called.at(-1)).toBe('pricing');
        expect(answer.text).not.toContain('Drill');
      }
      // Shell refusing this edge's workload a Pricing grant, or being out, is Pricing's step failing.
      for (const problem of [
        shellProblem('ExternalIdentityForbiddenProblem', 403, 'workload'),
        {
          audience: 'pricing',
          body: {
            _tag: 'ExternalIdentityUnavailableProblem',
            detail: 'Out',
            retryable: true,
            status: 503,
            title: 'Out',
            type: 'about:blank',
          },
          status: 503,
        },
      ]) {
        edge.owners.answers.exchangeProblem = problem;
        const { answer, record } = yield* ask(listing.reads(listing.prices));
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.text)).toMatchObject({ pricing: { state: 'unavailable' } });
        expect(record).toMatchObject({ partialReason: 'pricing_grant_unavailable' });
      }
      delete edge.owners.answers.exchangeProblem;
    }),
  );

  it.effect('refuses as before when Pricing answers a problem of the customer or of the question', () =>
    Effect.gen(function* pricingProblems() {
      const { ask, listing } = yield* pricedEdge();
      for (const [pricing, status, code] of [
        // A request Pricing rejects is an edge defect: it is never hidden in a partial answer.
        [pricingOwnProblem('CurrentPricingAlternativesInvalidProblem', 400), 400, 'REQUEST_INVALID'],
        [pricingOwnProblem('CurrentPricingAlternativesNotFoundProblem', 404), 404, 'CUSTOMER_DATA_NOT_FOUND'],
        [
          pricingOwnProblem('CurrentPricingAlternativesPolicyConflictProblem', 409),
          409,
          'PROFILE_RECONCILIATION_REQUIRED',
        ],
        [pricingOwnProblem('CurrentPricingAlternativesPolicyProblem', 422), 409, 'PROFILE_RECONCILIATION_REQUIRED'],
      ] as const) {
        const { answer, called, record } = yield* ask(listing.reads(pricing));
        expect([answer.status, problemCode(answer.text)]).toEqual([status, code]);
        expect(called.slice(-2)).toEqual(['pricing', 'read']);
        expect(record).toMatchObject({ failedOwner: 'pricing', outcomeCode: code });
        expect(answer.text).not.toContain('Drill');
      }
    }),
  );

  it.effect.each(['delegation', 'execution'] as const)('cuts off stalled pricing %s at 9750ms', (step) =>
    Effect.gen(function* stalledPricing() {
      const { ask, edge, listing } = yield* pricedEdge(10_000);
      const reached = yield* Deferred.make<boolean>();
      if (step === 'delegation') {
        edge.owners.answers.stalledPricingGrant = reached;
      } else {
        edge.owners.answers.noAnswer = reached;
      }
      const request = yield* Effect.forkChild(
        ask(listing.reads(failedRead('no answer'), { ...listing.original, appliedSort: 'PRICE_ASC' }), {
          ...listing.body,
          sort: 'PRICE_ASC',
        }),
      );
      yield* Deferred.await(reached);
      const stalled = edge.owners.calls.at(-1);
      expect(headerOf(stalled?.headers ?? [], 'x-ontos-deadline-ms')).toBe('9750');
      yield* TestClock.adjust(9749);
      expect(stalled?.signal.aborted).toBe(false);
      expect(recordsOf(edge.logs)).toHaveLength(0);
      yield* TestClock.adjust(1);
      const { answer, called, record } = yield* Fiber.join(request);
      expect(stalled?.signal.aborted).toBe(true);
      expect(record?.['latencyMillis']).toBe(9750);
      expect([answer.status, problemCode(answer.text)]).toEqual([503, 'CUSTOMER_DATA_UNAVAILABLE']);
      expect(called.slice(called.indexOf('pricing'))).toEqual(
        step === 'delegation' ? ['pricing'] : ['pricing', 'read'],
      );
      expect(
        edge.logs
          .filter(({ message }) => message === 'Commerce storefront pricing failure')
          .map(({ annotations }) => annotations),
      ).toEqual([{ correlationId: record?.['correlationId'], pricingBoundary: `${step}_cutoff` }]);
    }),
  );

  it.effect('reserves the answer once from the earlier discovery evidence expiry', () =>
    Effect.gen(function* evidenceDeadline() {
      const { edge, listing } = yield* pricedEdge(30_000);
      edge.owners.answers.listingReads = listing.reads(listing.prices);
      const answer = yield* edge.send('search.list', { body: listing.body, headers: signedHeaders });
      const record = recordsOf(edge.logs).at(-1);
      expect(answer.status).toBe(200);
      expect(record?.['outcomeCode']).toBe('SUCCESS');
      const owner = edge.owners.calls.find(({ url }) => new URL(url).pathname.startsWith('/pricing-api/'));
      expect(headerOf(owner?.headers ?? [], 'x-ontos-deadline-ms')).toBe('24750');
    }),
  );

  it.effect('distinguishes withheld and expired pricing from a timely verified answer', () =>
    Effect.gen(function* pricingAnswers() {
      const { edge, listing } = yield* pricedEdge(10_000);
      const expired = {
        ...listing.prices,
        prices: listing.prices.prices.map((price) => ({
          ...price,
          nextApplicabilityBoundary: listing.operationTime,
          observedAt: new Date(frozenMillis - 1).toISOString(),
        })),
      };
      for (const [pricing, boundary] of [
        [pricingDenied, 'execution_failed'],
        [{ kind: 'unavailable' }, 'answer_withheld'],
        [expired, 'answer_expired'],
        [listing.prices, undefined],
      ] as const) {
        edge.logs.length = 0;
        edge.owners.calls.length = 0;
        edge.owners.answers.listingReads = listing.reads(pricing);
        const answer = yield* edge.send('search.list', { body: listing.body, headers: signedHeaders });
        const record = recordsOf(edge.logs).at(-1);
        expect(answer.status).toBe(200);
        const owner = edge.owners.calls.findLast(({ url }) => new URL(url).pathname.startsWith('/pricing-api/'));
        expect(headerOf(owner?.headers ?? [], 'x-ontos-deadline-ms')).toBe('9750');
        expect(record?.['outcomeCode']).toBe(boundary === undefined ? 'SUCCESS' : 'PARTIAL');
        expect(
          edge.logs
            .filter(({ message }) => message === 'Commerce storefront pricing failure')
            .map(({ annotations }) => annotations),
        ).toEqual(
          boundary === undefined ? [] : [{ correlationId: record?.['correlationId'], pricingBoundary: boundary }],
        );
      }
    }),
  );

  it.effect('answers without prices when Pricing does not answer within its share of the deadline', () =>
    Effect.gen(function* slowPricing() {
      const { edge, listing } = yield* pricedEdge();
      const reached = yield* Deferred.make<boolean>();
      edge.owners.answers.noAnswer = reached;
      edge.owners.answers.listingReads = listing.reads(failedRead('no answer'));
      const request = yield* Effect.forkChild(edge.send('search.list', { body: listing.body, headers: signedHeaders }));
      yield* Deferred.await(reached);
      // Pricing's share ends short of the route deadline, leaving the time to answer the verified page.
      yield* TestClock.adjust(deadlineFor('search.list') - PRICING_ANSWER_RESERVE_MILLIS);
      const answer = yield* Fiber.join(request);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({ pricing: { state: 'unavailable' }, total: 1 });
      expect(headerOf(answer.headers, 'retry-after')).toBeUndefined();
      expect(recordsOf(edge.logs).at(-1)).toMatchObject({
        outcomeCode: 'PARTIAL',
        partialReason: 'pricing_unavailable',
      });
    }),
  );

  it.effect('refuses a price order, range or Price facet it cannot answer without prices, after asking Pricing', () =>
    Effect.gen(function* priceQuestions() {
      const { ask, listing } = yield* pricedEdge();
      // A Price facet is never bounded from a partial set of prices, so it needs every price as a range does.
      const faceted = pricedListingScript('faceted');
      for (const [body, page] of [
        [faceted.body, faceted.original],
        [
          { ...listing.body, sort: 'PRICE_ASC' },
          { ...listing.original, appliedSort: 'PRICE_ASC' },
        ],
        [
          { ...listing.body, sort: 'PRICE_DESC' },
          { ...listing.original, appliedSort: 'PRICE_DESC' },
        ],
        [{ ...listing.body, filters: { price: { max: '500', min: '150' } } }, listing.original],
      ] as const) {
        for (const pricing of [pricingDenied, pricingOutage]) {
          const { answer, called } = yield* ask(listing.reads(pricing, page), body);
          expect([answer.status, problemCode(answer.text)]).toEqual([503, 'CUSTOMER_DATA_UNAVAILABLE']);
          expect(headerOf(answer.headers, 'retry-after')).toBeUndefined();
          expect(called.slice(-2)).toEqual(['pricing', 'read']);
          expect(answer.text).not.toContain('Drill');
          expect(answer.text).not.toContain(listing.wire.productRef.resourceId);
        }
      }
    }),
  );

  it.effect('refuses as before when the profile, the customer context or the discovery proof fails', () =>
    Effect.gen(function* mandatoryGates() {
      const { ask, listing } = yield* pricedEdge();
      const scripted = listing.reads(pricingOutage);
      const contexts = scripted.slice(0, 3);
      for (const [reads, status, code] of [
        [[{ outcome: 'DENIED' }], 403, 'PROFILE_ACCESS_DENIED'],
        [[{ outcome: 'UNAVAILABLE', retryable: true }], 503, 'CUSTOMER_DATA_UNAVAILABLE'],
        [[...scripted.slice(0, 2), { outcome: 'CURRENCY_UNAVAILABLE' }], 503, 'CUSTOMER_DATA_UNAVAILABLE'],
        [[...scripted.slice(0, 2), failedRead('network failure')], 503, 'AUTHORIZATION_UNAVAILABLE'],
        [[...scripted.slice(0, 2), { outcome: 'MARKET_UNAVAILABLE_FOR_SELECTION' }], 503, 'CUSTOMER_DATA_UNAVAILABLE'],
        [[...contexts, { outcome: 'PROFILE_NOT_AVAILABLE' }], 403, 'PROFILE_ACCESS_DENIED'],
        [[...contexts, { outcome: 'PROFILE_RECONCILIATION_REQUIRED' }], 409, 'PROFILE_RECONCILIATION_REQUIRED'],
        [[...contexts, failedRead('network failure')], 503, 'CUSTOMER_DATA_UNAVAILABLE'],
      ] as const) {
        const { answer, called } = yield* ask(reads);
        expect([answer.status, problemCode(answer.text)]).toEqual([status, code]);
        expect(called).not.toContain('pricing');
        expect(answer.text).not.toContain('Drill');
      }
    }),
  );
});

pricingOutageScenario(pricedEdge, pricingDenied, pricingOutage);

describe('Commerce Search routes: the answer', () => {
  it.effect.each(searchRouteKeys)('preserves only the exact choice released by Search (%s)', (route) =>
    Effect.gen(function* exactChoice() {
      const edge = yield* makeEdge();
      const variant = { kind: 'variant', variantRef };
      const code = { codeKind: 'sku', kind: 'current_code', target: variant };
      const match = { code: 'SKU', historical: false, kind: 'code' };
      for (const [choice, navigation] of [
        [{ exactTarget: variant, matchReasons: [code] }, { exactTarget: { kind: 'variant', variantId } }],
        [
          { exactTarget: packageOption, matchReasons: [{ ...code, target: packageOption }] },
          { exactTarget: { kind: 'package', packageId, variantId } },
        ],
        // A disclosed reason alone is not a request for exact navigation.
        [{ matchReasons: [code] }, {}],
      ] as const) {
        edge.owners.answers.search = productAnswer(route, { ...productHit, ...choice });
        const answer = yield* edge.send(route, { body: questionOf(route, 'DRILL-12') });
        expect(answer.status).toBe(200);
        const items = [{ link: unavailableLink, matches: [match], name: 'Drill', productId, ...navigation }];
        const expected = {
          'search.full': {
            categories: { state: 'disabled' },
            content: { state: 'disabled' },
            groupOrder,
            products: { items },
            state: 'results',
          },
          'search.list': { items, sort: 'RELEVANCE', sorts: searchOffer.sorts, state: 'results' },
          'search.suggestions': { groups: [{ group: 'PRODUCTS', items }], state: 'suggestions' },
        };
        expect(JSON.parse(answer.text)).toEqual(expected[route]);
      }
    }),
  );

  it.effect.each(searchRouteKeys)('refuses a substituted exact target instead of returning the Product (%s)', (route) =>
    Effect.gen(function* wrongChoice() {
      const edge = yield* makeEdge();
      const matchReasons = [{ codeKind: 'sku', kind: 'current_code', target: packageOption }];
      for (const exactTarget of [
        { kind: 'variant', variantRef },
        { ...packageOption, variantRef: catalogRef('variant', secondVariantId) },
        { ...packageOption, variantRef: { ...variantRef, tenantId: foreignTenant } },
      ]) {
        edge.owners.answers.search = productAnswer(route, { ...productHit, exactTarget, matchReasons });
        const answer = yield* edge.send(route, { body: questionOf(route, 'DRILL-12') });
        expect([answer.status, problemCode(answer.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
        expect(answer.text).not.toContain(productId);
      }
    }),
  );

  it.effect.each(searchRouteKeys)('refuses a coherent Product and exact target from another Tenant (%s)', (route) =>
    Effect.gen(function* foreignProduct() {
      const edge = yield* makeEdge();
      const exactTarget = { kind: 'variant', variantRef: { ...variantRef, tenantId: foreignTenant } };
      edge.owners.answers.search = productAnswer(route, {
        ...productHit,
        exactTarget,
        identity: { kind: 'product', productRef: { ...productRef, tenantId: foreignTenant } },
        matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: exactTarget }],
      });
      const answer = yield* edge.send(route, { body: questionOf(route, 'DRILL-12') });
      expect(answer.status).toBe(503);
      expect(problemCode(answer.text)).toBe('SEARCH_UNAVAILABLE');
      expect(answer.text).not.toContain(variantId);
    }),
  );

  it.effect.each(['search.list', 'search.full'] as const)(
    'refuses a continuation Search no longer serves as SEARCH_RESTART_REQUIRED (%s)',
    (routeKey) =>
      Effect.gen(function* restartRequired() {
        const edge = yield* makeEdge();
        edge.owners.answers.search = searchAnswer({ state: 'restart_required' });
        const answered = yield* edge.send(routeKey, { body: { ...questionOf(routeKey, 'drill'), cursor: 'stale' } });
        expect([answered.status, problemCode(answered.text)]).toEqual([409, 'SEARCH_RESTART_REQUIRED']);
        expect(recordsOf(edge.logs)).toMatchObject([{ outcomeCode: 'SEARCH_RESTART_REQUIRED', routeKey }]);
      }),
  );

  it.effect.each(['search.list', 'search.full'] as const)(
    'answers a page of more Products than a public page holds as SEARCH_UNAVAILABLE, never truncated (%s)',
    (routeKey) =>
      Effect.gen(function* oversizedPage() {
        const pageOf = (length: number) => {
          const products = {
            hits: Array.from({ length }, (_, index) => ({
              ...productHit,
              identity: {
                kind: 'product',
                productRef: catalogRef('product', `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`),
              },
            })),
            total: { kind: 'exact', value: length },
          };
          return searchAnswer(
            routeKey === 'search.list'
              ? { appliedSort: 'RELEVANCE', ...searchOffer, products, state: 'results' }
              : {
                  categories: { state: 'disabled' },
                  content: { state: 'disabled' },
                  groupOrder,
                  products: { ...products, state: 'ready' },
                  state: 'results',
                },
          );
        };
        const edge = yield* makeEdge();
        edge.owners.answers.search = pageOf(25);
        const oversized = yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
        expect([oversized.status, problemCode(oversized.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
        expect(recordsOf(edge.logs)).toMatchObject([
          { failedOwner: searchAudience, outcomeCode: 'SEARCH_UNAVAILABLE', routeKey },
        ]);
        for (const size of [1, 24]) {
          const sampleEdge = yield* makeEdge();
          sampleEdge.owners.answers.search = pageOf(size);
          const full = yield* sampleEdge.send(routeKey, { body: questionOf(routeKey, 'drill') });
          expect(full.status).toBe(200);
          expect(full.text.split(`"name":"Drill"`)).toHaveLength(size + 1);
          expect(full.text.split('TEMPORARILY_UNAVAILABLE')).toHaveLength(size + 1);
          expect(kindsOf(sampleEdge.owners.calls)).toEqual([
            'storefront-registry',
            'registry',
            searchAudience,
            'search',
          ]);
        }
      }),
  );

  it.effect.each(searchRouteKeys)(
    'accepts the nil and maximum public UUID spellings and refuses a Product identifier the public contract cannot state (%s)',
    (route) =>
      Effect.gen(function* publicIdentifiers() {
        const edge = yield* makeEdge();
        for (const identifier of [
          '00000000-0000-0000-0000-000000000000',
          'ffffffff-ffff-ffff-ffff-ffffffffffff',
        ] as const) {
          edge.owners.answers.search = productAnswer(route, {
            ...productHit,
            identity: { kind: 'product', productRef: catalogRef('product', identifier) },
          });
          const accepted = yield* edge.send(route, { body: questionOf(route, 'DRILL-12') });
          expect(accepted.status).toBe(200);
          expect(accepted.text).toContain(identifier);
        }
        for (const identifier of [
          '20000000-0000-0000-8000-000000000000',
          '20000000-0000-4000-0000-000000000000',
        ] as const) {
          edge.owners.answers.search = productAnswer(route, {
            ...productHit,
            identity: { kind: 'product', productRef: catalogRef('product', identifier) },
          });
          const refused = yield* edge.send(route, { body: questionOf(route, 'DRILL-12') });
          expect([refused.status, problemCode(refused.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
        }
      }),
  );

  it.effect.each(['search.full', 'search.suggestions'] as const)(
    'refuses a category identifier the public contract states in lower case (%s)',
    (routeKey) =>
      Effect.gen(function* categoryIdentifiers() {
        const edge = yield* makeEdge();
        const upperCategoryId = '10000000-0000-4000-8000-00000000000C';
        const category = {
          identity: { categoryRef: catalogRef('product-category', upperCategoryId), kind: 'category' },
          title: 'Drills',
        };
        edge.owners.answers.search = searchAnswer(
          routeKey === 'search.full'
            ? {
                categories: { hits: [category], state: 'ready' },
                content: { state: 'disabled' },
                groupOrder,
                products: { hits: [productHit], state: 'ready' },
                state: 'results',
              }
            : { groups: [{ group: 'CATEGORIES', hits: [category] }], state: 'suggestions' },
        );
        const refused = yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
        expect([refused.status, problemCode(refused.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
        expect(refused.text).not.toContain(upperCategoryId);
        expect(refused.text).not.toContain('Drills');
      }),
  );

  it.effect('refuses facet text Search admits but the public contract cannot state as representable', () =>
    Effect.gen(function* unrepresentableFacetText() {
      const edge = yield* makeEdge();
      for (const text of ['re\u0000d', 're\uD800d'] as const) {
        edge.owners.answers.search = searchAnswer({
          appliedSort: 'RELEVANCE',
          ...searchOffer,
          facets: {
            groups: [
              {
                key: { definitionRef, kind: 'attribute' },
                kind: 'values',
                values: [{ count: 1, value: { kind: 'text', text } }],
              },
            ],
            state: 'ready',
          },
          products: { hits: [productHit] },
          state: 'results',
        });
        const refused = yield* edge.send('search.list', { body: questionOf('search.list', 'drill') });
        expect([refused.status, problemCode(refused.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
      }
    }),
  );

  it.effect('refuses suggestions of more Products than a public group holds, never truncating them (ADR-0041)', () =>
    Effect.gen(function* suggestionLength() {
      const edge = yield* makeEdge();
      const hits = Array.from({ length: 25 }, (_, index) => ({
        ...productHit,
        identity: {
          kind: 'product',
          productRef: catalogRef('product', `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`),
        },
      }));
      edge.owners.answers.search = searchAnswer({
        groups: [{ group: 'PRODUCTS', hits }],
        state: 'suggestions',
      });
      const answered = yield* edge.send('search.suggestions', { body: questionOf('search.suggestions', 'drill') });
      // Search itself offers at most 24 Product suggestions; more is an answer the edge cannot state.
      expect([answered.status, problemCode(answered.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
    }),
  );

  it.effect('projects a Product search answer field by field', () =>
    Effect.gen(function* productSearch() {
      const edge = yield* makeEdge();
      edge.owners.answers.search = searchAnswer({
        appliedSort: 'TITLE_ASC',
        ...searchOffer,
        facets: {
          groups: [
            {
              key: { kind: 'brand' },
              kind: 'values',
              values: [{ count: 3, value: { brandRef: catalogRef('brand', brandId), kind: 'brand' } }],
            },
            {
              key: { definitionRef, kind: 'attribute' },
              kind: 'values',
              values: [
                {
                  count: 2,
                  value: { kind: 'controlled', valueRef: catalogRef('controlled-attribute-value', valueId) },
                },
                { count: 1, value: { amount: '1.50', kind: 'measurement', unitRef } },
                { count: 4, value: { kind: 'text', text: 'red' } },
                { count: 5, value: { kind: 'special', state: 'NOT_APPLICABLE' } },
              ],
            },
            { key: { definitionRef, kind: 'attribute' }, kind: 'range', max: '12.5', min: '0.75', unitRef },
          ],
          state: 'ready',
        },
        products: {
          hits: [
            {
              exactTarget: packageOption,
              identity: { kind: 'product', productRef },
              matchReasons: [
                { codeKind: 'sku', kind: 'current_code', target: packageOption },
                { codeKind: 'sku', kind: 'historical_code', originalTarget: packageOption },
                { filter: 'brand', kind: 'applied_filter' },
              ],
              title: 'Drill',
            },
            {
              identity: { kind: 'product', productRef: catalogRef('product', secondProductId) },
              // Two Variants matched the same field the same way: one public match, and no target.
              matchReasons: [
                {
                  field: 'VARIANT_AXIS_VALUE',
                  kind: 'text',
                  mechanism: 'prefix',
                  variantRef: catalogRef('variant', secondVariantId),
                },
                {
                  field: 'VARIANT_AXIS_VALUE',
                  kind: 'text',
                  mechanism: 'prefix',
                  variantRef: catalogRef('variant', thirdVariantId),
                },
              ],
              title: 'Drill bits',
            },
          ],
          next: 'next-page',
          total: { kind: 'exact', value: 7 },
        },
        state: 'results',
      });
      const answered = yield* edge.send('search.list', { body: questionOf('search.list', 'drill') });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.text)).toEqual({
        facets: {
          items: [
            { key: { kind: 'brand' }, kind: 'values', values: [{ count: 3, value: { brandId, kind: 'brand' } }] },
            {
              key: { attributeId, kind: 'attribute' },
              kind: 'values',
              values: [
                { count: 2, value: { kind: 'controlled', valueId } },
                { count: 1, value: { amount: '1.50', kind: 'measurement', unitId } },
                { count: 4, value: { kind: 'text', text: 'red' } },
                { count: 5, value: { kind: 'special', state: 'NOT_APPLICABLE' } },
              ],
            },
            { key: { attributeId, kind: 'attribute' }, kind: 'range', max: '12.5', min: '0.75', unitId },
          ],
          state: 'ready',
        },
        items: [
          {
            exactTarget: { kind: 'package', packageId, variantId },
            link: unavailableLink,
            matches: [
              { code: 'SKU', historical: false, kind: 'code' },
              { code: 'SKU', historical: true, kind: 'code' },
              { filter: 'BRAND', kind: 'filter' },
            ],
            name: 'Drill',
            productId,
          },
          {
            link: unavailableLink,
            matches: [{ field: 'VARIANT_AXIS_VALUE', kind: 'text', mechanism: 'PREFIX' }],
            name: 'Drill bits',
            productId: secondProductId,
          },
        ],
        nextCursor: 'next-page',
        sort: 'TITLE_ASC',
        sorts: searchOffer.sorts,
        state: 'results',
        total: 7,
      });
      for (const owned of ownerOnly) {
        expect(answered.text).not.toContain(owned);
      }
    }),
  );

  it.effect('asks Search for no facets when the question leaves them out, and answers facets Search cannot count', () =>
    Effect.gen(function* facetStates() {
      const edge = yield* makeEdge();
      const products = { hits: [], total: { kind: 'exact', value: 0 } };
      edge.owners.answers.search = searchAnswer({
        appliedSort: 'RELEVANCE',
        ...searchOffer,
        products,
        state: 'results',
      });
      const leftOut = yield* edge.send('search.list', { body: { locale, query: 'drill' } });
      expect(leftOut.status).toBe(200);
      expect(JSON.parse(leftOut.text)).toEqual({
        items: [],
        sort: 'RELEVANCE',
        sorts: searchOffer.sorts,
        state: 'results',
        total: 0,
      });
      const asked = edge.owners.calls.filter(({ kind }) => kind === 'search').map(({ body }) => JSON.parse(body));
      expect(asked).toEqual([{ languageTag: locale, query: 'drill' }]);
      edge.owners.answers.search = searchAnswer({
        appliedSort: 'RELEVANCE',
        ...searchOffer,
        facets: { state: 'unavailable' },
        products,
        state: 'results',
      });
      const uncounted = yield* edge.send('search.list', { body: { facets: true, locale, query: 'drill' } });
      expect(uncounted.status).toBe(200);
      expect(JSON.parse(uncounted.text)).toEqual({
        facets: { state: 'unavailable' },
        items: [],
        sort: 'RELEVANCE',
        sorts: searchOffer.sorts,
        state: 'results',
        total: 0,
      });
    }),
  );

  it.effect('projects a Full Search answer with Products, Categories and Content field by field', () =>
    Effect.gen(function* fullSearch() {
      const edge = yield* makeEdge();
      edge.owners.answers.search = searchAnswer({
        categories: { hits: [categoryHit], state: 'ready' },
        content: { hits: [contentHit, linkedGuide, unroutedGuide], state: 'ready' },
        groupOrder,
        products: { hits: [productHit], next: 'products-2', state: 'ready', total: { kind: 'exact', value: 1 } },
        state: 'results',
      });
      const answered = yield* edge.send('search.full', { body: questionOf('search.full', 'drill') });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.text)).toEqual({
        categories: { items: [publicCategory], state: 'ready' },
        content: { items: [publicContent, publicGuide, publicUnroutedGuide], state: 'ready' },
        groupOrder,
        products: { items: [publicProduct], nextCursor: 'products-2', total: 1 },
        state: 'results',
      });
      for (const owned of contentOwnerOnly) {
        expect(answered.text).not.toContain(owned);
      }
    }),
  );

  it.effect('reads a single bounded suggestion group without per-hit calls', () =>
    Effect.gen(function* boundedSuggestions() {
      for (const size of [1, 24, 25]) {
        const edge = yield* makeEdge();
        const hits = Array.from({ length: size }, (_, index) => ({
          ...productHit,
          identity: {
            kind: 'product',
            productRef: catalogRef('product', `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`),
          },
        }));
        edge.owners.answers.search = searchAnswer({ groups: [{ group: 'PRODUCTS', hits }], state: 'suggestions' });
        const answer = yield* edge.send('search.suggestions', { body: questionOf('search.suggestions', 'dri') });
        expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry', searchAudience, 'search']);
        if (size > 24) {
          expect([answer.status, problemCode(answer.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
        } else {
          expect(answer.status).toBe(200);
          expect(answer.text.split('TEMPORARILY_UNAVAILABLE')).toHaveLength(size + 1);
        }
      }
    }),
  );

  it.effect('projects suggestions of every group field by field', () =>
    Effect.gen(function* suggestions() {
      const edge = yield* makeEdge();
      edge.owners.answers.search = searchAnswer({
        groups: [
          { group: 'PRODUCTS', hits: [productHit] },
          { group: 'CATEGORIES', hits: [categoryHit] },
          { group: 'CONTENT', hits: [contentHit, linkedGuide, unroutedGuide] },
        ],
        state: 'suggestions',
      });
      const answered = yield* edge.send('search.suggestions', { body: questionOf('search.suggestions', 'dri') });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.text)).toEqual({
        groups: [
          { group: 'PRODUCTS', items: [publicProduct] },
          { group: 'CATEGORIES', items: [publicCategory] },
          { group: 'CONTENT', items: [publicContent, publicGuide, publicUnroutedGuide] },
        ],
        state: 'suggestions',
      });
      for (const owned of contentOwnerOnly) {
        expect(answered.text).not.toContain(owned);
      }
    }),
  );

  it.effect('projects the address Search confirmed, or why there is none, on each hit of a Full Search', () =>
    Effect.gen(function* linkedFullSearch() {
      const edge = yield* makeEdge();
      const address = 'https://shop.example.test/produkt/vrtacka?varianta=1';
      const categoryLink = { state: 'available', url: 'https://shop.example.test/kategorie/vrtacky' } as const;
      edge.owners.answers.search = searchAnswer({
        categories: {
          hits: [{ ...categoryHit, link: categoryLink }],
          state: 'ready',
        },
        content: {
          hits: [{ ...contentHit, link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } }],
          state: 'ready',
        },
        groupOrder,
        products: {
          hits: [{ ...productHit, link: { navigationHint: 'not_applied', state: 'available', url: address } }],
          state: 'ready',
        },
        state: 'results',
      });
      const answered = yield* edge.send('search.full', { body: questionOf('search.full', 'drill') });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.text)).toEqual({
        categories: {
          items: [{ ...publicCategory, link: categoryLink }],
          state: 'ready',
        },
        content: {
          items: [{ ...publicContent, link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } }],
          state: 'ready',
        },
        groupOrder,
        products: {
          items: [{ ...publicProduct, link: { navigationHint: 'not_applied', state: 'available', url: address } }],
        },
        state: 'results',
      });
    }),
  );

  it.effect('passes the configured group order through as given, a disabled group in its place', () =>
    Effect.gen(function* configuredOrder() {
      const edge = yield* makeEdge();
      const reordered = ['CONTENT', 'PRODUCTS', 'CATEGORIES'];
      edge.owners.answers.search = searchAnswer({
        categories: { state: 'disabled' },
        content: { hits: [], state: 'ready' },
        groupOrder: reordered,
        products: { hits: [], state: 'ready' },
        state: 'results',
      });
      const answered = yield* edge.send('search.full', { body: questionOf('search.full', 'drill') });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.text)).toEqual({
        categories: { state: 'disabled' },
        content: { items: [], state: 'ready' },
        groupOrder: reordered,
        products: { items: [] },
        state: 'results',
      });
      // An answer that names no order, or a group twice, is not a Full Search answer.
      const unordered = {
        categories: { state: 'disabled' },
        content: { hits: [], state: 'ready' },
        products: { hits: [], state: 'ready' },
        state: 'results',
      };
      for (const answer of [unordered, { ...unordered, groupOrder: ['CONTENT', 'CONTENT', 'PRODUCTS'] }]) {
        edge.owners.answers.search = searchAnswer(answer);
        const refused = yield* edge.send('search.full', { body: questionOf('search.full', 'drill') });
        expect([refused.status, problemCode(refused.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
      }
    }),
  );

  it.effect('keeps a group Search turned off as its typed disabled state', () =>
    Effect.gen(function* disabledGroup() {
      const edge = yield* makeEdge();
      edge.owners.answers.search = searchAnswer({
        categories: { state: 'disabled' },
        content: { hits: [], state: 'ready' },
        groupOrder,
        products: { hits: [], state: 'ready' },
        state: 'results',
      });
      const answered = yield* edge.send('search.full', { body: questionOf('search.full', 'drill') });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.text)).toEqual({
        categories: { state: 'disabled' },
        content: { items: [], state: 'ready' },
        groupOrder,
        products: { items: [] },
        state: 'results',
      });
    }),
  );
});

describe('Commerce Search routes: price range and price order', () => {
  it.effect('refuses a Guest price question as REQUEST_INVALID without a Search credential', () =>
    Effect.gen(function* guestPrice() {
      const edge = yield* makeEdge();
      const asks = [{ sort: 'PRICE_ASC' }, { sort: 'PRICE_DESC' }, { filters: { price: { max: '500', min: '150' } } }];
      for (const ask of asks) {
        const answered = yield* edge.send('search.list', { body: { locale, query: 'drill', ...ask } });
        expect([answered.status, problemCode(answered.text)]).toEqual([400, 'REQUEST_INVALID']);
      }
      expect(kindsOf(edge.owners.calls)).not.toContain(searchAudience);
    }),
  );

  it('asks Search for the same price range and order, with no currency or Unit of its own', () => {
    const question = productSearchQuestion(
      {
        filters: { categoryIds: [attributeId], price: { min: '150' } },
        locale,
        query: 'drill',
        retail: { ...retail, pricing: 'one_unit' },
        sort: 'PRICE_DESC',
      },
      tenantId,
    );
    expect(question.sort).toBe('PRICE_DESC');
    expect(question.filters?.price).toStrictEqual({ min: '150' });
  });
});

const companyA = '90000000-0000-4000-8000-00000000000a';
const companyB = '90000000-0000-4000-8000-00000000000b';
/** A company the signed-in representative does not act for, named by hand. */
const companyC = '90000000-0000-4000-8000-00000000000c';
const proofA = `ccc:discovery:v1:${'a'.repeat(16)}.${'a'.repeat(24)}`;
const proofB = `ccc:discovery:v1:${'b'.repeat(16)}.${'b'.repeat(24)}`;
const proofsHeld = new Map([
  [companyA, proofA],
  [companyB, proofB],
]);
const privateProductId = '10000000-0000-4000-8000-0000000000aa';
/** A Product only company A's index holds, with its Variant as the exact choice. */
const privateVariant = { kind: 'variant', variantRef } as const;
const privateHit = {
  ...productHit,
  exactTarget: privateVariant,
  identity: { kind: 'product', productRef: catalogRef('product', privateProductId) },
  matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: privateVariant }],
  title: 'Private drill',
};
const buyerHeaders = { 'ontos-channel': 'B2B', 'ontos-customer-session': sessionCookie };
const companyMarket = 'market-cz';
const buyerBody = (routeKey: SearchRouteKey, counterpartyId: string) => ({
  ...questionOf(routeKey, 'drill'),
  b2b: { counterpartyId, marketId: companyMarket },
});
const decodeProofQuestion = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ counterpartyId: Schema.optional(Schema.String.pipe(Schema.brand('CounterpartyId'))) }),
  ),
);
const decodeSearchQuestion = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ b2b: Schema.optional(Schema.Struct({ discoveryProof: Schema.String })) })),
);

/**
 * Customer Context issues a proof only for a company the session acts for; Search answers each company from its own
 * index, so only company A's proof finds A's private Product.
 */
const scriptCompanies = (answers: OwnerAnswers, routeKey: SearchRouteKey) => {
  answers.proofFor = (body) => {
    const { counterpartyId } = decodeProofQuestion(body);
    const held = counterpartyId === undefined ? undefined : proofsHeld.get(counterpartyId);
    return held === undefined ? { outcome: 'DENIED' } : { ...issued, discoveryProof: held };
  };
  answers.searchFor = (body) =>
    productAnswer(routeKey, decodeSearchQuestion(body).b2b?.discoveryProof === proofA ? privateHit : productHit);
};

const searchBodies = (calls: readonly Outbound[]) =>
  calls.filter(({ kind }) => kind === 'search').map(({ body }) => decodeJsonObject(JSON.parse(body)));

describe('Business buyer search on the B2B Channel', () => {
  it.effect.each(searchRouteKeys)(
    "serves company A's buyer A's private Product and Variant, and company B's buyer and a Guest never (%s)",
    (routeKey) =>
      Effect.gen(function* companies() {
        const edge = yield* makeEdge();
        const { answers, calls } = edge.owners;
        scriptCompanies(answers, routeKey);
        const forA = yield* edge.send(routeKey, { body: buyerBody(routeKey, companyA), headers: buyerHeaders });
        expect(forA.status).toBe(200);
        expect(forA.text).toContain(privateProductId);
        expect(forA.text).toContain(variantId);
        expect(forA.text).not.toContain('prices');
        const proof = Option.getOrThrow(Option.fromNullishOr(calls.find(({ kind }) => kind === 'proof')));
        expect(headerOf(proof.headers, 'authorization')).toBe('Bearer customer');
        expect(JSON.parse(proof.body)).toEqual({
          channel: 'B2B',
          counterpartyId: companyA,
          languageTag: locale,
          marketId: companyMarket,
          storefrontAppId: 'shop-a',
          tenantId,
        });
        expect(searchBodies(calls)).toEqual([
          {
            ...ownerQuestionOf(routeKey, 'drill'),
            b2b: { counterpartyId: companyA, discoveryProof: proofA, marketId: companyMarket },
          },
        ]);
        // Search is asked with a credential of this request alone, never the shared Guest search assertion.
        for (const { headers } of calls.filter(({ audience }) => audience === searchAudience)) {
          expect(headerOf(headers, 'x-ontos-storefront-search-read')).toBeUndefined();
        }
        const forB = yield* edge.send(routeKey, { body: buyerBody(routeKey, companyB), headers: buyerHeaders });
        const guest = yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
        for (const other of [forB, guest]) {
          expect(other.status).toBe(200);
          expect(other.text).toContain(productId);
          expect(other.text).not.toContain(privateProductId);
          expect(other.text).not.toContain(variantId);
        }
        const [, askedForB, askedForGuest] = searchBodies(calls);
        expect(askedForB).toMatchObject({ b2b: { counterpartyId: companyB, discoveryProof: proofB } });
        expect(askedForGuest).toEqual(ownerQuestionOf(routeKey, 'drill'));
        expectPrivate(edge, forA, [proofA, proofB]);
      }),
  );

  it.effect.each(searchRouteKeys)(
    'refuses a company the session does not hold, a proof named by hand and a buyer revoked before Search (%s)',
    (routeKey) =>
      Effect.gen(function* refusals() {
        const edge = yield* makeEdge();
        const { answers, calls } = edge.owners;
        scriptCompanies(answers, routeKey);
        const handEdited = yield* edge.send(routeKey, { body: buyerBody(routeKey, companyC), headers: buyerHeaders });
        expect([handEdited.status, problemCode(handEdited.text)]).toEqual([403, 'PROFILE_ACCESS_DENIED']);
        expect(kindsOf(calls)).not.toContain('search');
        const namedProof = yield* edge.send(routeKey, {
          body: {
            ...questionOf(routeKey, 'drill'),
            b2b: { counterpartyId: companyA, discoveryProof: proofA, marketId: companyMarket },
          },
          headers: buyerHeaders,
        });
        expect([namedProof.status, problemCode(namedProof.text)]).toEqual([400, 'REQUEST_INVALID']);
        expect(kindsOf(calls).filter((kind) => kind === 'proof')).toHaveLength(1);
        // Revoked after Customer Context issued the proof: Search's re-admission refuses the buyer, never the storefront.
        answers.searchFor = () => ({ body: declaredProblem(routeKey, 403), status: 403 });
        const revoked = yield* edge.send(routeKey, { body: buyerBody(routeKey, companyA), headers: buyerHeaders });
        expect([revoked.status, problemCode(revoked.text)]).toEqual([403, 'PROFILE_ACCESS_DENIED']);
        answers.searchFor = () => ({ body: declaredProblem(routeKey, 503), status: 503 });
        const unavailable = yield* edge.send(routeKey, { body: buyerBody(routeKey, companyA), headers: buyerHeaders });
        expect([unavailable.status, problemCode(unavailable.text)]).toEqual([503, 'SEARCH_UNAVAILABLE']);
        expect(unavailable.text).not.toContain(productId);
        expectPrivate(edge, revoked, [proofA, proofB]);
      }),
  );

  it.effect.each(['search.list', 'search.full'] as const)(
    'answers a business buyer restart when Search no longer serves its continuation (%s)',
    (routeKey) =>
      Effect.gen(function* restart() {
        const edge = yield* makeEdge();
        scriptCompanies(edge.owners.answers, routeKey);
        edge.owners.answers.searchFor = () => searchAnswer({ state: 'restart_required' });
        const answered = yield* edge.send(routeKey, {
          body: { ...buyerBody(routeKey, companyA), cursor: 'continuation-of-another-company' },
          headers: buyerHeaders,
        });
        expect(problemCode(answered.text)).toBe('SEARCH_RESTART_REQUIRED');
      }),
  );

  it.effect('never selects a company on B2C, beside Retail or with a price question', () =>
    Effect.gen(function* misplaced() {
      const edge = yield* makeEdge();
      scriptCompanies(edge.owners.answers, 'search.list');
      const onB2c = yield* edge.send('search.list', {
        body: buyerBody('search.list', companyA),
        headers: { 'ontos-customer-session': sessionCookie },
      });
      expect([onB2c.status, problemCode(onB2c.text)]).toEqual([403, 'STOREFRONT_CHANNEL_FORBIDDEN']);
      for (const body of [
        { ...buyerBody('search.list', companyA), retail },
        { ...buyerBody('search.list', companyA), sort: 'PRICE_ASC' },
        {
          ...buyerBody('search.list', companyA),
          b2b: { counterpartyId: companyA.toUpperCase(), marketId: companyMarket },
        },
      ]) {
        const refused = yield* edge.send('search.list', { body, headers: buyerHeaders });
        expect([refused.status, problemCode(refused.text)]).toEqual([400, 'REQUEST_INVALID']);
      }
      expect(kindsOf(edge.owners.calls)).not.toContain('proof');
      expect(kindsOf(edge.owners.calls)).not.toContain('search');
    }),
  );

  it.effect.each(searchRouteKeys)(
    "neither uses nor fills the Guest's shared Registry answer and search assertion for a buyer (%s)",
    (routeKey) =>
      Effect.gen(function* unshared() {
        const edge = yield* makeEdge();
        const { answers, calls } = edge.owners;
        scriptCompanies(answers, routeKey);
        const registryCalls = () => kindsOf(calls).filter((kind) => kind === 'registry').length;
        const buyerFirst = yield* edge.send(routeKey, { body: buyerBody(routeKey, companyA), headers: buyerHeaders });
        expect(buyerFirst.status).toBe(200);
        expect(registryCalls()).toBe(1);
        // The Guest after the buyer finds nothing shared: it asks Registry itself, then shares with the next Guest.
        yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
        expect(registryCalls()).toBe(2);
        yield* edge.send(routeKey, { body: questionOf(routeKey, 'drill') });
        expect(registryCalls()).toBe(2);
        // The buyer after the Guests takes none of theirs.
        yield* edge.send(routeKey, { body: buyerBody(routeKey, companyA), headers: buyerHeaders });
        expect(registryCalls()).toBe(3);
        const searchExchanges = calls.filter(({ audience }) => audience === searchAudience);
        expect(searchExchanges.map(({ headers }) => headerOf(headers, 'x-ontos-storefront-search-read'))).toEqual([
          undefined,
          'search',
          undefined,
        ]);
      }),
  );
});

const retailRouteKeys = ['search.full', 'search.suggestions'] as const;
const retailQuestionOf = (routeKey: SearchRouteKey) => ({ ...questionOf(routeKey, canary), retail });

describe('Retail shopper on Full Search and suggestions', () => {
  it.effect.each(retailRouteKeys)(
    'checks the customer and releases only the proof of the selected profile to Search, never as a Guest (%s)',
    (routeKey) =>
      Effect.gen(function* signedInQuestion() {
        const edge = yield* makeEdge();
        const { answers, calls } = edge.owners;
        answers.search = productAnswer(routeKey, productHit);
        const answer = yield* edge.send(routeKey, { body: retailQuestionOf(routeKey), headers: signedHeaders });
        expect(answer.status).toBe(200);
        expect(answer.text).toContain(productId);
        expect(answer.text).not.toContain('prices');
        expect(kindsOf(calls)).toEqual([
          'storefront-registry',
          'registry',
          'session',
          customerAudience,
          'proof',
          searchAudience,
          'search',
        ]);
        const hop = (name: string) =>
          Option.getOrThrow(Option.fromNullishOr(calls.find(({ audience, kind }) => (audience ?? kind) === name)));
        expect(headerOf(hop('proof').headers, 'authorization')).toBe('Bearer customer');
        expect(JSON.parse(hop('proof').body)).toEqual({
          ...retail,
          channel: 'B2C',
          languageTag: locale,
          storefrontAppId: 'shop-a',
          tenantId,
        });
        expect(searchBodies(calls)).toEqual([
          { ...ownerQuestionOf(routeKey, canary), retail: { discoveryProof, marketId: retail.marketId } },
        ]);
        // Search is asked with a credential of this request alone, never the shared Guest search assertion.
        expect(headerOf(hop(searchAudience).headers, 'x-ontos-storefront-search-read')).toBeUndefined();
        expect(recordsOf(edge.logs).map(({ actorKind }) => actorKind)).toEqual(['retail']);
        expectPrivate(edge, answer);
      }),
  );

  it.effect.each(retailRouteKeys)(
    'refuses a missing session, a profile the session does not hold and one revoked before Search, never as a Guest (%s)',
    (routeKey) =>
      Effect.gen(function* refusals() {
        const edge = yield* makeEdge();
        const { answers, calls } = edge.owners;
        answers.search = productAnswer(routeKey, productHit);
        const missing = yield* edge.send(routeKey, { body: retailQuestionOf(routeKey) });
        expect([missing.status, problemCode(missing.text)]).toEqual([401, 'CUSTOMER_SESSION_REQUIRED']);
        answers.proof = { outcome: 'DENIED' };
        const denied = yield* edge.send(routeKey, { body: retailQuestionOf(routeKey), headers: signedHeaders });
        expect([denied.status, problemCode(denied.text)]).toEqual([403, 'PROFILE_ACCESS_DENIED']);
        expect(kindsOf(calls)).not.toContain('search');
        // Revoked after Customer Context issued the proof: Search's own admission refuses the shopper with its typed
        // denial, and the question is not asked again as a Guest.
        answers.proof = issued;
        answers.searchFor = () => selectionDenied(routeKey);
        const revoked = yield* edge.send(routeKey, { body: retailQuestionOf(routeKey), headers: signedHeaders });
        expect([revoked.status, problemCode(revoked.text)]).toEqual([403, 'PROFILE_ACCESS_DENIED']);
        // Search's 403 is a storefront Search refuses, whatever the question selects: never told as the profile's.
        answers.searchFor = () => ({ body: declaredProblem(routeKey, 403), status: 403 });
        const storefront = yield* edge.send(routeKey, { body: retailQuestionOf(routeKey), headers: signedHeaders });
        expect([storefront.status, problemCode(storefront.text)]).toEqual([403, 'STOREFRONT_NOT_PERMITTED']);
        const asked = { ...ownerQuestionOf(routeKey, canary), retail: { discoveryProof, marketId: retail.marketId } };
        expect(searchBodies(calls)).toEqual([asked, asked]);
        for (const refused of [missing, denied, revoked, storefront]) {
          expect(refused.text).not.toContain(productId);
          expectPrivate(edge, refused);
        }
      }),
  );

  it.effect(
    "refuses a malformed Retail selection on every question in the listing's order: the session, then the question",
    () =>
      Effect.gen(function* malformedSelection() {
        const edge = yield* makeEdge();
        const { calls } = edge.owners;
        for (const routeKey of searchRouteKeys) {
          const selections = [
            null,
            {},
            { ...retail, extra: 1 },
            // Only a listing may ask for the customer's prices.
            ...(routeKey === 'search.list' ? [] : [{ ...retail, pricing: 'one_unit' }]),
          ];
          for (const selection of selections) {
            const body = { ...questionOf(routeKey, canary), retail: selection };
            calls.length = 0;
            const missing = yield* edge.send(routeKey, { body });
            expect([missing.status, problemCode(missing.text)]).toEqual([401, 'CUSTOMER_SESSION_REQUIRED']);
            expect(kindsOf(calls)).toEqual(['storefront-registry', 'registry']);
            calls.length = 0;
            const signed = yield* edge.send(routeKey, { body, headers: signedHeaders });
            expect([signed.status, problemCode(signed.text)]).toEqual([400, 'REQUEST_INVALID']);
            expect(kindsOf(calls)).toEqual(['storefront-registry', 'registry', 'session']);
            expectPrivate(edge, signed);
          }
        }
      }),
  );

  it.effect.each(retailRouteKeys)(
    "answers an unreadable body as a Guest's invalid question, without verifying the session it presents (%s)",
    (routeKey) =>
      Effect.gen(function* unreadableBody() {
        const edge = yield* makeEdge();
        const answer = yield* edge.send(routeKey, { headers: signedHeaders, rawBody: `{"retail":${canary}` });
        expect([answer.status, problemCode(answer.text)]).toEqual([400, 'REQUEST_INVALID']);
        expect(kindsOf(edge.owners.calls)).toEqual(['storefront-registry', 'registry']);
        expectPrivate(edge, answer);
      }),
  );

  it.effect.each(retailRouteKeys)('never selects a Retail profile on B2B or beside a company (%s)', (routeKey) =>
    Effect.gen(function* misplaced() {
      const edge = yield* makeEdge();
      const onB2b = yield* edge.send(routeKey, {
        body: retailQuestionOf(routeKey),
        headers: { ...signedHeaders, 'ontos-channel': 'B2B' },
      });
      expect([onB2b.status, problemCode(onB2b.text)]).toEqual([403, 'STOREFRONT_CHANNEL_FORBIDDEN']);
      const both = yield* edge.send(routeKey, {
        body: { ...retailQuestionOf(routeKey), b2b: { counterpartyId: companyA, marketId: companyMarket } },
        headers: signedHeaders,
      });
      expect([both.status, problemCode(both.text)]).toEqual([400, 'REQUEST_INVALID']);
      expect(kindsOf(edge.owners.calls)).not.toContain('proof');
      expect(kindsOf(edge.owners.calls)).not.toContain('search');
    }),
  );
});

it.effect.each(['search.full', 'search.suggestions'] as const)(
  "keeps a Guest's refusals in their order: an unregistered origin or a retired storefront before an unreadable body (%s)",
  (routeKey) =>
    Effect.gen(function* guestOrder() {
      const edge = yield* makeEdge();
      const unreadable = '{"locale":';
      const foreignOrigin = yield* edge.send(routeKey, {
        headers: { origin: 'https://elsewhere.example.test' },
        rawBody: unreadable,
      });
      expect([foreignOrigin.status, problemCode(foreignOrigin.text)]).toEqual([403, 'ORIGIN_NOT_ALLOWED']);
      // A fresh edge, so no Current answer is shared from the request before.
      const retiredEdge = yield* makeEdge();
      retiredEdge.owners.answers.registry = 'NOT_CURRENT';
      const retired = yield* retiredEdge.send(routeKey, { rawBody: unreadable });
      expect([retired.status, problemCode(retired.text)]).toEqual([403, 'STOREFRONT_NOT_CURRENT']);
      expect(kindsOf([...edge.owners.calls, ...retiredEdge.owners.calls])).not.toContain('search');
    }),
);

describe('Commerce Search routes: the Guest preview', () => {
  const receipt = 'current.QUJDREVGR0hJSktM.bW5vcHFyc3R1dnd4eXo';
  const executionNonce = '20000000-0000-4000-8000-000000000001';
  const revisionId = '20000000-0000-4000-8000-000000000002';
  const previewBody = { executionNonce, limit: 12, locale, query: canary, receipt, revisionId };
  const reversed = ['CONTENT', 'CATEGORIES', 'PRODUCTS'];
  it.effect('binds signed-in previews to the session selection and never retries denied profiles as Guest', () =>
    Effect.gen(function* signedPreview() {
      const b2b = { counterpartyId: companyA, marketId: companyMarket };
      for (const [body, headers, audience, selection] of [
        [
          { ...previewBody, retail },
          signedHeaders,
          { channel: 'B2C', ...retail },
          { retail: { discoveryProof, marketId: retail.marketId } },
        ],
        [{ ...previewBody, b2b }, buyerHeaders, { channel: 'B2B', ...b2b }, { b2b: { ...b2b, discoveryProof } }],
      ] as const) {
        const edge = yield* makeEdge();
        edge.owners.answers.search = searchAnswer({
          kind: 'comparison',
          live: { groupOrder, productRefs: [], total: 0 },
          proposed: { groupOrder: reversed, productRefs: [], total: 0 },
        });
        const answer = yield* edge.send('search.preview', { body, headers });
        expect(answer.status).toBe(200);
        expect(searchBodies(edge.owners.calls)).toMatchObject([
          { proof: receipt, request: { audience, ...selection } },
        ]);
        edge.owners.answers.proof = { outcome: 'DENIED' };
        const denied = yield* edge.send('search.preview', { body, headers });
        expect([denied.status, problemCode(denied.text)]).toStrictEqual([403, 'PROFILE_ACCESS_DENIED']);
        expect(searchBodies(edge.owners.calls)).toHaveLength(1);
      }
    }),
  );
  it.effect(
    'relays the receipt and the exact request on a fresh delegation under a generated correlation and answers the comparison field by field',
    () =>
      Effect.gen(function* compare() {
        const edge = yield* makeEdge();
        edge.owners.answers.search = searchAnswer({
          kind: 'comparison',
          live: { groupOrder: [...groupOrder], productRefs: [catalogRef('product', productId)], total: 1 },
          proposed: { groupOrder: reversed, productRefs: [], total: 0 },
        });
        const answer = yield* edge.send('search.preview', {
          body: previewBody,
          headers: { 'x-correlation-id': 'caller-correlation-0001' },
        });
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.text)).toStrictEqual({
          live: { groupOrder: [...groupOrder], productIds: [productId], total: 1 },
          proposed: { groupOrder: reversed, productIds: [], total: 0 },
          state: 'comparison',
        });
        const { calls } = edge.owners;
        expect(kindsOf(calls)).toStrictEqual(['storefront-registry', 'registry', searchAudience, 'search']);
        const exchange = Option.getOrThrow(
          Option.fromNullishOr(calls.find(({ audience }) => audience === searchAudience)),
        );
        expect(headerOf(exchange.headers, 'x-ontos-storefront-search-read')).toBeUndefined();
        const search = Option.getOrThrow(Option.fromNullishOr(calls.find(({ kind }) => kind === 'search')));
        expect(search.url).toBe(`${issuer}/${searchAudience}-api/reads/guest-preview`);
        expect(JSON.parse(search.body)).toStrictEqual({
          proof: receipt,
          request: {
            executionNonce,
            intent: { kind: 'full_search', languageTag: locale, pageSize: 12, purpose: 'text', query: canary },
            revisionId,
            storefrontAppId: 'shop-a',
          },
        });
        const correlation = headerOf(answer.headers, 'x-correlation-id');
        expect(correlation).toMatch(uuid);
        expect(correlation).not.toBe('caller-correlation-0001');
        for (const { headers } of calls) {
          expect(headerOf(headers, 'x-correlation-id')).toBe(correlation);
        }
        const observed = JSON.stringify([
          calls.map(({ headers, url }) => [headers, url]),
          edge.logs,
          spanText(edge.spans),
          answer.headers,
        ]);
        expect(observed).not.toContain(canary);
        expect(observed).not.toContain(receipt);
      }),
  );
  it.effect('answers a receipt Search refuses, used or expired or foreign, as STOREFRONT_NOT_PERMITTED', () =>
    Effect.gen(function* refusedReceipt() {
      // The receipt is the staff member's and the storefront's, never the buyer's: every audience answers alike.
      const b2b = { counterpartyId: companyA, marketId: companyMarket };
      for (const sent of [
        { body: previewBody },
        { body: { ...previewBody, retail }, headers: signedHeaders },
        { body: { ...previewBody, b2b }, headers: buyerHeaders },
      ]) {
        const edge = yield* makeEdge();
        edge.owners.answers.search = {
          body: decodeJsonObject(
            Schema.encodeUnknownSync(GuestPreviewForbiddenProblemSchema)({
              _tag: 'GuestPreviewForbiddenProblem',
              detail: 'Refused by Commerce Search',
              status: 403,
              title: 'Refused',
              type: 'about:blank',
            }),
          ),
          status: 403,
        };
        const { status, text } = yield* edge.send('search.preview', sent);
        expect([status, problemCode(text)]).toStrictEqual([403, 'STOREFRONT_NOT_PERMITTED']);
        expect(searchBodies(edge.owners.calls)).toHaveLength(1);
        expect(text).not.toContain(receipt);
      }
    }),
  );
  it.effect('asks a blank question as empty_query and explains one Product field by field', () =>
    Effect.gen(function* explain() {
      const blank = yield* makeEdge();
      blank.owners.answers.search = searchAnswer({ kind: 'empty_query' });
      const empty = yield* blank.send('search.preview', { body: { ...previewBody, query: ' ' } });
      expect([empty.status, JSON.parse(empty.text)]).toStrictEqual([200, { state: 'empty_query' }]);
      expect(JSON.parse(blank.owners.calls.find(({ kind }) => kind === 'search')?.body ?? '{}')).toHaveProperty(
        'request.intent',
        { kind: 'full_search', languageTag: locale, pageSize: 12, purpose: 'empty_query', query: ' ' },
      );
      const edge = yield* makeEdge();
      edge.owners.answers.search = searchAnswer({
        kind: 'explanation',
        live: {
          kind: 'in_answer',
          matches: [{ queryTerms: ['drill'], reason: { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'prefix' } }],
          pinned: false,
          position: 1,
        },
        proposed: { kind: 'not_in_answer' },
      });
      const answer = yield* edge.send('search.preview', { body: { ...previewBody, explain: { productId } } });
      expect(JSON.parse(edge.owners.calls.find(({ kind }) => kind === 'search')?.body ?? '{}')).toHaveProperty(
        'request.explain',
        catalogRef('product', productId),
      );
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toStrictEqual({
        live: {
          kind: 'in_answer',
          matches: [{ match: { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'PREFIX' }, queryTerms: ['drill'] }],
          pinned: false,
          position: 1,
        },
        proposed: { kind: 'not_in_answer' },
        state: 'explanation',
      });
    }),
  );
  it.effect('refuses the B2B Channel, an undeclared member and a malformed nonce before any Search credential', () =>
    Effect.gen(function* invalidPreview() {
      for (const [sent, expected] of [
        [{ body: previewBody, headers: { 'ontos-channel': 'B2B' } }, [403, 'STOREFRONT_CHANNEL_FORBIDDEN']],
        [{ body: { ...previewBody, storefrontAppId: 'shop-b' } }, [400, 'REQUEST_INVALID']],
        [{ body: { ...previewBody, executionNonce: 'not-a-uuid' } }, [400, 'REQUEST_INVALID']],
      ] as const) {
        const edge = yield* makeEdge();
        const { status, text } = yield* edge.send('search.preview', sent);
        expect([status, problemCode(text)]).toStrictEqual(expected);
        const kinds = kindsOf(edge.owners.calls);
        expect(kinds).not.toContain('search');
        expect(kinds).not.toContain(searchAudience);
      }
    }),
  );
});
