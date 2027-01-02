import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { PORTAL_SET_COOKIES_HEADER } from '@app/commerce-storefront-api-contracts/portal-realm';
import {
  COMMERCE_PORTAL_COOKIE_PREFIX,
  CUSTOMER_OPERATION_HEADER,
  shopperClientHeadersOf,
} from '@app/commerce-customer-context-contracts/portal-session';
import { CATALOG_PAGE_PRICES_USE_HEADER } from '@app/pricing-contracts/catalog-page-prices';
import type { CatalogPagePricesUse } from '@app/pricing-contracts/catalog-page-prices';
import { ByteSize, Context, Duration, Effect, Match, Option, Predicate, Record, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from 'effect/http';
import type { HttpServerRequest } from 'effect/http';
import { toSetCookieHeaders } from 'effect/http/Cookies';
import { HttpApiSchema } from 'effect/http-api';

import { channelOutboundTransport, refuseOwnerFailure } from './channel-gateway.ts';
import { relayShopperOrigin } from './channel-cors.ts';
import { portalCredential } from './customer-session.ts';
import type { OwnerCause } from './owner-outcome-mapping.ts';

/*
 * Demo divergence (demo/sales-crm only): the edge half of the portal groups (`portal-realm.ts` of the contracts). One
 * fixed operation of the Commerce Portal realm per route, called through the Shell with the storefront workload's
 * delegated credential, the portal-realm cookies of `Ontos-Customer-Session` and the admitted `Origin`. The realm proves
 * the session and trusts the origin itself; its answer is decoded with the route's own public schema, never relayed.
 */

export const PORTAL_REALM = 'commerce-customer-context';
const PORTAL_PREFIX = '/api/portal-auth';
/** The most bytes of a realm answer the edge reads; a page of 500 prices is about 600 kB. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
/** How long the realm may take to answer; the route's own deadline bounds the whole request. */
const REALM_TIMEOUT = Duration.seconds(25);

/** One realm operation: its method, its path below the realm's base and the JSON body of a change. */
export interface RealmCall {
  readonly body?: Schema.Json;
  readonly method: 'GET' | 'POST';
  /** What the account is read for, on the one realm route that serves more than its own operation. */
  readonly operation?: string;
  readonly path: `/${string}`;
  /** Stated by a route that drops the rest of a priced page; never taken from the shopper's request. */
  readonly pricesUse?: CatalogPagePricesUse;
}

/** The realm's answer as the edge reads it. */
export interface RealmAnswer {
  readonly body: Schema.Json | undefined;
  /** The realm's own refusal code, which only ever selects the public one. */
  readonly code: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  /** The realm's `Set-Cookie` values of its own cookies. */
  readonly setCookies: readonly string[];
  readonly status: number;
}

const isPortalCookie = (cookie: string) =>
  cookie.replace(/^__Secure-/u, '').startsWith(COMMERCE_PORTAL_COOKIE_PREFIX) && !/[\r\n]/u.test(cookie);

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const RefusalSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  retryAfterSeconds: Schema.optionalKey(Schema.Finite),
});
const refusalOf = Schema.decodeUnknownOption(RefusalSchema);

const retryAfterOf = (header: string | undefined, stated: number | undefined): number | undefined => {
  const seconds = stated ?? (header === undefined ? undefined : Number(header));
  return seconds === undefined || !Number.isFinite(seconds) || seconds < 0
    ? undefined
    : Math.min(86_400, Math.max(1, Math.ceil(seconds)));
};

const answerLimit = Context.make(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_ANSWER_BYTES));

/** Calls one realm operation, once, as the storefront workload and with the shopper's portal session and origin. */
export const callRealm = Effect.fn('PortalRealm.call')(function* callRealm(
  channel: StorefrontChannelRequestContext,
  request: HttpServerRequest.HttpServerRequest,
  call: RealmCall,
) {
  const delegation = yield* channel.delegate(PORTAL_REALM);
  const presented = Option.fromNullishOr(request.headers['ontos-customer-session']);
  const headers = Record.getSomes({
    authorization: delegation.authorization.pipe(Redacted.value, Option.some),
    [CATALOG_PAGE_PRICES_USE_HEADER]: Option.fromNullishOr(call.pricesUse),
    cookie: presented.pipe(
      Option.flatMap((value) => portalCredential(Redacted.make(value))),
      Option.map(Redacted.value),
    ),
    [CUSTOMER_OPERATION_HEADER]: Option.fromNullishOr(call.operation),
    origin: Option.fromNullishOr(request.headers['origin']),
    'x-correlation-id': Option.some(channel.correlationId),
    'x-ontos-composition-revision': Option.some(delegation.compositionRevision),
  });
  const target = HttpClientRequest.make(call.method)(`${delegation.apiBaseUrl.href}${PORTAL_PREFIX}${call.path}`);
  const outgoing = call.body === undefined ? Effect.succeed(target) : HttpClientRequest.bodyJson(target, call.body);
  return yield* outgoing.pipe(
    Effect.map(HttpClientRequest.setHeaders({ ...headers, ...shopperClientHeadersOf(request.headers) })),
    Effect.flatMap((built) => HttpClient.execute(built).pipe(Effect.timeout(REALM_TIMEOUT))),
    Effect.flatMap((response) =>
      response.text.pipe(
        Effect.map((text): RealmAnswer => {
          const body = text === '' ? undefined : Option.getOrUndefined(parseJson(text));
          const refusal = Option.getOrUndefined(refusalOf(body));
          return {
            body,
            code: refusal?.code,
            retryAfterSeconds: retryAfterOf(response.headers['retry-after'], refusal?.retryAfterSeconds),
            setCookies: toSetCookieHeaders(response.cookies).filter(isPortalCookie),
            status: response.status,
          };
        }),
      ),
    ),
    Effect.provideContext(Context.merge(channelOutboundTransport, answerLimit)),
    Effect.catch((error) =>
      Effect.logWarning('Commerce Portal realm call failed', error).pipe(
        Effect.annotateLogs({ realmPath: call.path }),
        Effect.andThen(refuseOwnerFailure(channel, { code: 'AUTHORIZATION_UNAVAILABLE' })),
      ),
    ),
  );
});

/** A change the realm guards against CSRF: the origin the boundary admitted is required, and the realm checks it too. */
export const requireShopperOrigin = (
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<string, StorefrontProblem> => relayShopperOrigin(channel, request.headers);

const sessionCause = (code: string | undefined): OwnerCause =>
  code === 'session_expired' ? { code: 'CUSTOMER_SESSION_EXPIRED' } : { code: 'CUSTOMER_SESSION_INVALID' };

const forbiddenCause = (code: string | undefined): OwnerCause =>
  Match.value(code).pipe(
    Match.withReturnType<OwnerCause>(),
    Match.when('origin_not_trusted', () => ({ code: 'ORIGIN_NOT_ALLOWED' })),
    Match.when('verification_required', () => ({ code: 'PORTAL_EMAIL_UNVERIFIED' })),
    Match.when('session_limit_reached', () => ({ code: 'PORTAL_SESSION_LIMIT_REACHED' })),
    Match.when('account_disabled', () => ({ code: 'PORTAL_ACCOUNT_DISABLED' })),
    Match.when('enrollment_rejected', () => ({ code: 'ACTION_PERMISSION_DENIED' })),
    // The realm proves the session but does not admit the person as a customer of this Tenant (yet).
    Match.orElse(() => ({ code: 'PROFILE_ACCESS_DENIED' })),
  );

const delayed = <Cause extends OwnerCause>(cause: Cause, { retryAfterSeconds }: RealmAnswer): OwnerCause =>
  retryAfterSeconds === undefined ? cause : { ...cause, retryAfterSeconds };

/** The public meaning of a realm refusal of a read. */
const readCause = (answer: RealmAnswer): OwnerCause =>
  Match.value(answer.status).pipe(
    Match.withReturnType<OwnerCause>(),
    Match.when(400, () => ({ code: 'REQUEST_INVALID' })),
    Match.when(401, () => sessionCause(answer.code)),
    Match.when(403, () => forbiddenCause(answer.code)),
    Match.when(404, () =>
      answer.code === 'attempt_not_found'
        ? { code: 'CUSTOMER_ENROLLMENT_NOT_FOUND' }
        : { code: 'AUTHORIZATION_UNAVAILABLE' },
    ),
    Match.when(429, () => delayed({ code: 'REQUEST_LIMIT_EXCEEDED' }, answer)),
    Match.when(
      (status) => status >= 500,
      () => delayed({ code: 'CUSTOMER_DATA_UNAVAILABLE' }, answer),
    ),
    Match.orElse(() => ({ code: 'AUTHORIZATION_UNAVAILABLE' })),
  );

/** The public meaning of a realm refusal of a change; a refused change changed nothing. */
const changeCause = (answer: RealmAnswer): OwnerCause =>
  Match.value(answer.status).pipe(
    Match.withReturnType<OwnerCause>(),
    Match.when(400, () => ({ code: 'ACTION_INVALID_INPUT', status: 400 })),
    Match.when(401, () => sessionCause(answer.code)),
    Match.when(403, () => forbiddenCause(answer.code)),
    Match.when(404, () =>
      answer.code === 'attempt_not_found'
        ? { code: 'CUSTOMER_ENROLLMENT_NOT_FOUND' }
        : { code: 'AUTHORIZATION_UNAVAILABLE' },
    ),
    Match.when(409, () => ({ code: 'ACTION_REVISION_CONFLICT', status: 409 })),
    Match.when(422, () => ({ code: 'ACTION_INVALID_INPUT', status: 422 })),
    Match.when(429, () => delayed({ code: 'ACTION_RATE_LIMITED', retryable: true }, answer)),
    Match.when(
      (status) => status >= 500,
      () => delayed({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 }, answer),
    ),
    Match.orElse(() => ({ code: 'AUTHORIZATION_UNAVAILABLE' })),
  );

const isSuccess = (answer: RealmAnswer) => answer.status >= 200 && answer.status < 300;

/**
 * The realm's success answer decoded with the route's public schema, or the route's refusal. `refusal` states the
 * route's own meaning of a realm refusal before the common one; a success the schema refuses is an owner fault.
 */
export const realmAnswer = Effect.fnUntraced(function* realmAnswer<Body, Encoded>(
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  answer: RealmAnswer,
  schema: Schema.Codec<Body, Encoded>,
  kind: 'change' | 'read',
  refusal?: (answer: RealmAnswer) => OwnerCause | undefined,
) {
  if (!isSuccess(answer)) {
    return yield* refuseOwnerFailure(
      channel,
      refusal?.(answer) ?? (kind === 'read' ? readCause(answer) : changeCause(answer)),
    );
  }
  return yield* Schema.decodeUnknownEffect(schema)(answer.body, { onExcessProperty: 'ignore' }).pipe(
    Effect.catchTag('SchemaError', (error) =>
      Effect.logWarning('Commerce Portal realm answer is malformed', error).pipe(
        Effect.andThen(
          refuseOwnerFailure(
            channel,
            kind === 'read' ? { code: 'CUSTOMER_DATA_UNAVAILABLE' } : { code: 'ACTION_COMMIT_UNCONFIRMED' },
          ),
        ),
      ),
    ),
  );
});

/** The cookies the realm set, as the route's declared response header; none is left out of the answer. */
export const portalCookieHeaders = ({ setCookies }: Pick<RealmAnswer, 'setCookies'>) =>
  setCookies.length === 0 ? {} : { [PORTAL_SET_COOKIES_HEADER]: setCookies };

/** A realm answer of `200` with its cookies. */
export const answerWithCookies = <Body>(body: Body, answer: Pick<RealmAnswer, 'setCookies'>) =>
  HttpApiSchema.withHeaders({ body, headers: portalCookieHeaders(answer) });

/** Whether a value is a realm refusal with this code. */
export const hasRealmCode = (answer: RealmAnswer, code: string) =>
  !isSuccess(answer) && Predicate.isString(answer.code) && answer.code === code;
