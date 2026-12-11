import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import { StorefrontChannelRequest } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { COMMERCE_PORTAL_COOKIE_PREFIX } from '@app/commerce-customer-context-contracts/portal-session';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { withOwnModuleCredential } from '@app/shared-contracts/gateway-context-server';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { ByteSize, Context, Duration, Effect, Match, Option, Record, Redacted, Result, Schema, pipe } from 'effect';
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpEffect,
  HttpIncomingMessage,
  HttpServerResponse,
} from 'effect/http';
import { toSetCookieHeaders } from 'effect/http/Cookies';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import {
  DEMO_OWNER_LOCATION_HEADER,
  DEMO_OWNER_RETRY_AFTER_HEADER,
  DEMO_OWNER_SET_COOKIES_HEADER,
  DEMO_OWNER_STATUS_HEADER,
} from '../../shared/demo-owner-requests.ts';
import type { DemoOwnerRequest } from '../../shared/demo-owner-requests.ts';
import { channelOutboundTransport, refuseOwnerFailure, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { portalCredential } from './customer-session.ts';

/*
 * Demo divergence (demo/sales-crm only), see `shared/demo-owner-requests.ts`. The boundary has admitted the request
 * (access token, module state, Channel, Current application and, when it carries one, the registered origin). Only the
 * owner requests listed here are relayed, each once, with a fresh credential of the edge relaying the Storefront client.
 * The customer a merchandise request names must be the account the portal realm admits for the presented session.
 */

export const demoOwnerRequestsEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.demo-owner-requests',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const PORTAL_REALM = 'commerce-customer-context';
const PORTAL_PREFIX = '/api/portal-auth/';
/** The most bytes of an owner answer the relay reads; the AKROS navigation tree is about 230 kB. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

/** The owner requests a demo storefront may make outside the portal realm, by owner. */
const relayedPaths = {
  catalog: ['POST /reads/catalog-media-content'],
  'commerce-customer-context': [],
  'commerce-market-catalog': ['POST /reads/current-market-catalog'],
  merchandise: ['POST /reads/records', 'POST /reads/media', 'POST /merchandise/actions/place-storefront-order'],
  'work-tasks': ['POST /work-tasks/actions/submit-storefront-inquiry'],
} as const satisfies Record<DemoOwnerRequest['owner'], readonly string[]>;

/** A route of the portal realm's storefront surface, never one outside it. */
const isPortalRoute = (path: string) => path.startsWith(PORTAL_PREFIX) && !path.includes('..') && !path.includes('//');

export const isRelayed = ({ method, owner, path }: Pick<DemoOwnerRequest, 'method' | 'owner' | 'path'>): boolean =>
  owner === PORTAL_REALM ? isPortalRoute(path) : relayedPaths[owner].some((route) => route === `${method} ${path}`);

const notPermitted = { code: 'STOREFRONT_NOT_PERMITTED' } as const;
const unavailable = { code: 'AUTHORIZATION_UNAVAILABLE' } as const;
const sessionInvalid = { code: 'CUSTOMER_SESSION_INVALID' } as const;
const invalid = { code: 'REQUEST_INVALID' } as const;

const isPortalCookie = (cookie: string) =>
  cookie.replace(/^__Secure-/u, '').startsWith(COMMERCE_PORTAL_COOKIE_PREFIX) && !/[\r\n]/u.test(cookie);

interface Shopper {
  /** Only the portal realm's cookies of the presented session. */
  readonly cookie: Option.Option<Redacted.Redacted>;
  /** The origin the boundary admitted against the registration. */
  readonly origin: string | undefined;
}

/** How long one owner may take to answer; the route's own deadline bounds the whole request. */
const OWNER_TIMEOUT = Duration.seconds(25);

/** The part of a merchandise records request the relay decides on; the owner receives the request unchanged. */
const RecordsRequestSchema = Schema.Struct({
  view: Schema.Struct({
    storefront: Schema.Literal(true),
    storefrontCustomerOrders: Schema.optionalKey(Schema.Struct({ customerAccountId: Schema.Json })),
  }),
});
const decodeRecordsRequest = Schema.decodeUnknownOption(RecordsRequestSchema);

/** The customer a storefront order names, if any; the owner receives the request unchanged (its digest is kept). */
const OrderRequestSchema = Schema.Struct({
  command: Schema.Struct({
    customerAccountId: Schema.optionalKey(Schema.Json),
    partyId: Schema.optionalKey(Schema.Json),
  }),
});
const decodeOrderRequest = Schema.decodeUnknownOption(OrderRequestSchema);

/** The owner answer a relay reads: bounded, never followed, never cached. */
const ownerAnswerLimit = Context.make(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_ANSWER_BYTES));

const ownerRequestOf = (call: DemoOwnerRequest, base: URL) => {
  const request = HttpClientRequest.make(call.method)(`${base.href}${call.path}`);
  return call.body === undefined ? Effect.succeed(request) : HttpClientRequest.bodyJson(request, call.body);
};

/** One owner request through the Shell, with this edge's credential relaying the Storefront client. */
const callOwner = Effect.fn('DemoOwnerRequests.call')(function* callOwner(
  channel: StorefrontChannelRequestContext,
  call: DemoOwnerRequest,
  shopper: Shopper,
) {
  const delegation = yield* channel.delegate(call.owner);
  const realm = call.owner === PORTAL_REALM;
  const headers = Record.getSomes({
    authorization: Option.some(Redacted.value(delegation.authorization)),
    cookie: realm ? pipe(shopper.cookie, Option.map(Redacted.value)) : Option.none(),
    'idempotency-key': Option.fromNullishOr(call.idempotencyKey),
    origin: realm ? Option.fromNullishOr(shopper.origin) : Option.none(),
    'x-correlation-id': Option.some(channel.correlationId),
    'x-ontos-composition-revision': Option.some(delegation.compositionRevision),
  });
  return yield* ownerRequestOf(call, delegation.apiBaseUrl).pipe(
    Effect.map(HttpClientRequest.setHeaders(headers)),
    Effect.flatMap((request) => HttpClient.execute(request).pipe(Effect.timeout(OWNER_TIMEOUT))),
    Effect.flatMap((response) =>
      response.text.pipe(
        Effect.map((text) => ({
          location: Option.fromNullishOr(response.headers['location']),
          retryAfter: Option.fromNullishOr(response.headers['retry-after']),
          setCookies: realm ? toSetCookieHeaders(response.cookies).filter(isPortalCookie) : [],
          status: response.status,
          text,
        })),
      ),
    ),
    Effect.provideContext(Context.merge(channelOutboundTransport, ownerAnswerLimit)),
    Effect.catch((error) =>
      Effect.logWarning('Demo owner relay failed', error).pipe(
        Effect.annotateLogs({ owner: call.owner }),
        Effect.andThen(refuseOwnerFailure(channel, unavailable)),
      ),
    ),
  );
});

type OwnerAnswer = Effect.Success<ReturnType<typeof callOwner>>;

const encodeCookies = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * The owner's status and portal cookies also travel as response headers, ahead of the body: a storefront keeps a
 * session revocation or rotation even when it cannot read the answer's body. They are not `Set-Cookie`, so no browser
 * ever applies them to this host.
 */
const announceOwnerAnswer = ({ location, retryAfter, setCookies, status }: OwnerAnswer) =>
  encodeCookies(setCookies).pipe(
    Effect.orDie,
    Effect.flatMap((cookies) =>
      HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(
          HttpServerResponse.setHeaders(response, {
            [DEMO_OWNER_SET_COOKIES_HEADER]: cookies,
            [DEMO_OWNER_STATUS_HEADER]: String(status),
            ...Record.getSomes({
              [DEMO_OWNER_LOCATION_HEADER]: location,
              [DEMO_OWNER_RETRY_AFTER_HEADER]: retryAfter,
            }),
          }),
        ),
      ),
    ),
  );

const AccountSchema = Schema.Struct({
  account: Schema.Struct({
    id: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('CustomerAccountId')),
    partyId: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('PartyId')),
  }),
  state: Schema.Literal('authenticated'),
});

/** The customer account the portal realm admits for the presented session; a request naming a customer needs one. */
const admittedAccount = Effect.fn('DemoOwnerRequests.account')(function* admittedAccount(
  channel: StorefrontChannelRequestContext,
  shopper: Shopper,
) {
  if (Option.isNone(shopper.cookie)) {
    return yield* channel.refuse(sessionInvalid);
  }
  const answer = yield* callOwner(
    channel,
    { method: 'GET', owner: PORTAL_REALM, path: `${PORTAL_PREFIX}customer-account` },
    shopper,
  );
  if (answer.status !== 200) {
    return yield* channel.refuse(answer.status === 401 || answer.status === 403 ? sessionInvalid : unavailable);
  }
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AccountSchema))(answer.text).pipe(
    Effect.map(({ account }) => account),
    Effect.catchTag('SchemaError', () => channel.refuse(sessionInvalid)),
  );
});

/** The customer a request names: the account and, for an order, its Party. */
interface NamedCustomer {
  readonly customerAccountId: Schema.Json;
  readonly partyId?: Schema.Json;
}

type BodyCheck = Result.Result<Option.Option<NamedCustomer>, typeof invalid | typeof notPermitted>;

const pass: BodyCheck = Result.succeed(Option.none());

/**
 * Only a storefront view of the merchandise records is read, and a merchandise request that names a customer names
 * exactly the account (and its Party) the portal realm admits for the presented session. The request is never
 * rewritten: an order's idempotency digest covers its exact body.
 */
const bodyCheck = (call: DemoOwnerRequest): BodyCheck => {
  if (call.owner !== 'merchandise' || call.path === '/reads/media') {
    return pass;
  }
  if (call.path === '/reads/records') {
    return Option.match(decodeRecordsRequest(call.body), {
      onNone: (): BodyCheck => Result.fail(notPermitted),
      onSome: ({ view: { storefrontCustomerOrders } }): BodyCheck =>
        Result.succeed(
          Option.map(Option.fromNullishOr(storefrontCustomerOrders), ({ customerAccountId }) => ({
            customerAccountId,
          })),
        ),
    });
  }
  return Option.match(decodeOrderRequest(call.body), {
    onNone: (): BodyCheck => Result.fail(invalid),
    // A guest order names no customer; a signed-in one names the admitted customer and their Party, never another.
    onSome: ({ command: { customerAccountId, partyId } }): BodyCheck =>
      customerAccountId === undefined && partyId === undefined
        ? pass
        : Result.succeed(Option.some({ customerAccountId: customerAccountId ?? null, partyId: partyId ?? null })),
  });
};

const admitOwnerBody = (channel: StorefrontChannelRequestContext, call: DemoOwnerRequest, shopper: Shopper) =>
  Result.match(bodyCheck(call), {
    onFailure: (cause) => channel.refuse(cause),
    onSuccess: Option.match({
      onNone: () => Effect.void,
      onSome: (named: NamedCustomer) =>
        admittedAccount(channel, shopper).pipe(
          Effect.flatMap((account) =>
            named.customerAccountId === account.id && (named.partyId === undefined || named.partyId === account.partyId)
              ? Effect.void
              : channel.refuse(sessionInvalid),
          ),
        ),
    }),
  });

/** The Shell's live-changes stream, which this edge reaches as itself for an admitted storefront. */
const SHELL_LIVE_CHANGES_PATH = '/shell-super-app-api/live-changes';
const STOREFRONT_API_APP_ID = 'commerce-storefront-api';

const liveRefusal = (status: number) =>
  Match.value(status).pipe(
    Match.when(401, () => ({ code: 'STOREFRONT_AUTHENTICATION_FAILED' }) as const),
    Match.when(403, () => notPermitted),
    Match.orElse(() => unavailable),
  );

/**
 * The storefront's live-changes stream, after the boundary admitted the request (access token, module state, Channel,
 * Current application, registered origin): the Shell's stream for the token's company and the named owners, opened
 * with this edge's module credential and the storefront's access token, relayed frame by frame while it lasts.
 */
const liveChanges = Effect.fn('DemoOwnerRequests.liveChanges')(function* liveChanges({
  query,
  request,
}: {
  readonly query: { readonly owners: string };
  readonly request: HttpServerRequest.HttpServerRequest;
}) {
  const channel = yield* StorefrontChannelRequest;
  const accessToken = (request.headers['authorization'] ?? '').replace(/^Bearer /iu, '');
  const response = yield* withOwnModuleCredential(
    { callingAppId: STOREFRONT_API_APP_ID, requestCorrelation: channel.correlationId },
    (transport) =>
      HttpClient.execute(
        HttpClientRequest.get(new URL(SHELL_LIVE_CHANGES_PATH, transport.baseUrl).href).pipe(
          HttpClientRequest.setHeaders({
            accept: 'text/event-stream',
            'x-api-key': Redacted.value(transport.apiKey),
            'x-correlation-id': channel.correlationId,
            'x-ontos-live-audiences': query.owners,
            'x-ontos-storefront-access-token': accessToken,
          }),
        ),
      ).pipe(Effect.timeout(OWNER_TIMEOUT)),
  ).pipe(
    Effect.provideContext(channelOutboundTransport),
    Effect.catch((error) =>
      Effect.logWarning('Demo live changes could not be opened', error).pipe(
        Effect.andThen(refuseOwnerFailure(channel, unavailable)),
      ),
    ),
  );
  if (response.status !== 200) {
    return yield* channel.refuse(liveRefusal(response.status));
  }
  return HttpServerResponse.stream(response.stream, {
    contentType: 'text/event-stream; charset=utf-8',
    headers: { 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' },
  });
});

const relay = Effect.fn('DemoOwnerRequests.relay')(function* relay({
  payload,
  request,
}: {
  readonly payload: DemoOwnerRequest;
  readonly request: HttpServerRequest.HttpServerRequest;
}): Effect.fn.Return<
  string,
  StorefrontProblem,
  HttpClient.HttpClient | HttpServerRequest.HttpServerRequest | StorefrontChannelRequest
> {
  const channel = yield* StorefrontChannelRequest;
  if (!isRelayed(payload)) {
    return yield* channel.refuse(notPermitted);
  }
  const presented = request.headers['ontos-customer-session'];
  const shopper: Shopper = {
    cookie: presented === undefined ? Option.none() : portalCredential(Redacted.make(presented)),
    origin: request.headers['origin'],
  };
  yield* admitOwnerBody(channel, payload, shopper);
  const answer = yield* callOwner(channel, payload, shopper);
  yield* announceOwnerAnswer(answer);
  return answer.text;
});

export const demoOwnerRequestsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'demo-owner-requests',
  (handlers) => handlers.handle('relay', relay).handleRaw('live-changes', liveChanges),
).pipe(Layer.provide(storefrontChannelBoundaryLive(demoOwnerRequestsEntrypoint)), Layer.provide(FetchHttpClient.layer));
