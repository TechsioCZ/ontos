import { StorefrontCartChangeResponseSchema } from '@app/commerce-storefront-api-contracts/carts';
import { makeStorefrontProblem, StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontProblem, StorefrontProblemCause } from '@app/commerce-storefront-api-contracts/problems';
import { StorefrontSelectorSchema } from '@app/commerce-storefront-api-contracts/retail-address';
import {
  applySafeHeaders,
  CUSTOMER_SESSION_COOKIE,
  endedSessionUntold,
  guardStateChange,
  guestSessionOfCookie,
  hostOfRequest,
  marketChoiceToken,
  selectionOfCookie,
  sessionOfCookie,
  withGuestSession,
  withoutCustomerSession,
  withoutEndedSessionMark,
  withMarketChoiceCookie,
} from '@app/storefront-foundation/bff';
import { CartRelay } from '@app/storefront-foundation/d24';
import type {
  CartRelayAnswered,
  CartRelayInput,
  CartRelayResult,
  CartRelayRoute,
} from '@app/storefront-foundation/d24';
import { StorefrontConnection } from '@app/storefront-foundation/host/deployment';
import type { ConnectionValue } from '@app/storefront-foundation/host/deployment';
import type { StorefrontMarketSelection } from '@app/storefront-url-contracts';
import { HttpServerRequest } from 'effect/http';
import { Effect, Option, Redacted, Result, Schema } from 'effect';

import { CART_BFF_PREFIX, cartBffPath } from '../cart/cart-bff-paths.ts';
import { TokenWireSchema } from '../cart/cart-wire.ts';
import { newCorrelation } from './request-identity-seam.ts';
import { StorefrontSecurity } from './storefront-security.ts';

/*
 * The Cart routes of the application's own backend (E29 #1906, #1974; ADR-0037, ADR-0041). The browser calls these and
 * only these. Each is exactly one request of the Storefront API, relayed by the foundation's `CartRelay`: this module
 * decides nothing of the Cart, reads nothing else and never joins two answers. What it adds is the application's own
 * boundary: the approved host and, for a change, the approved origin and the anti-forgery token; the Market of the
 * visitor's own selection; the customer's session and the Guest reference from their HttpOnly cookies; and what leaves
 * for the browser: the owner's declared answer, the revision as ETag, and never a token, a session, a Guest reference or
 * a receipt. A Guest reference the API issues is kept in the Guest cookie and removed from the body.
 */

const CONTENT_JSON = 'application/json; charset=utf-8';
const CONTENT_PROBLEM = 'application/problem+json; charset=utf-8';
const CONTENT_TYPE = 'content-type';

/** The relayed route of a method and an address: a fixed address, or one named line of the Cart. */
const FIXED_ROUTES = new Map<string, CartRelayRoute>([
  ['GET /carts/current', 'read'],
  ['GET /carts/current/checkout-entry', 'checkout-entry'],
  ['GET /me', 'me'],
  ['POST /carts/current/choices', 'choice'],
  ['POST /carts/current/lines', 'add'],
  ['POST /carts/current/price-confirmation', 'confirm-price'],
  ['POST /carts/current/transfer', 'transfer'],
  ['POST /carts/current/repeat-order', 'repeat-order'],
]);
const LINE_ADDRESS = /^\/carts\/current\/lines\/(?<line>[^/]+)$/u;
const LINE_ROUTES = new Map<string, CartRelayRoute>([
  ['DELETE', 'remove'],
  ['PATCH', 'change'],
]);

interface BffRoute {
  readonly lineId: Option.Option<string>;
  readonly route: CartRelayRoute;
}

/** The relayed route a method and an address name; none for anything else. */
export const cartRouteOf = (method: string, pathname: string): Option.Option<BffRoute> => {
  if (!pathname.startsWith(`${CART_BFF_PREFIX}/`)) {
    return Option.none();
  }
  const path = pathname.slice(CART_BFF_PREFIX.length);
  const verb = method.toUpperCase();
  const fixed = Option.fromUndefinedOr(FIXED_ROUTES.get(`${verb} ${path}`));
  if (Option.isSome(fixed)) {
    return Option.some({ lineId: Option.none<string>(), route: fixed.value });
  }
  const named = Option.fromUndefinedOr(LINE_ADDRESS.exec(path)?.groups?.['line']).pipe(
    Option.flatMap(Option.liftThrowable(decodeURIComponent)),
  );
  const route = Option.fromUndefinedOr(LINE_ROUTES.get(verb));
  return Option.all({ lineId: named, route }).pipe(
    Option.map(({ lineId, route: found }) => ({ lineId: Option.some(lineId), route: found })),
  );
};

const MOST_BODY_BYTES = 16 * 1024;
const BODY_TIMEOUT = '5 seconds';

const isChange = (route: CartRelayRoute) => route !== 'read' && route !== 'checkout-entry' && route !== 'me';

/** Whether the `Cookie` header names a cookie, however broken its value: a broken session is still a session that was presented. */
export const holdsCookieNamed = (header: string | null, name: string): boolean =>
  (header ?? '').split(';').some((part) => part.trim().startsWith(`${name}=`));

const encodeProblem = Schema.encodeUnknownEffect(Schema.fromJsonString(StorefrontProblemSchema));
const encodeNothing = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ outcome: Schema.Literal('NOTHING_TO_TRANSFER') })),
);
const encodeToken = Schema.encodeUnknownEffect(Schema.fromJsonString(TokenWireSchema));

export const problemResponse = Effect.fn('CartBff.problemResponse')(function* problemAnswer(
  problem: StorefrontProblem,
  base: Headers,
  retryAfter?: string,
) {
  const headers = new Headers(base);
  headers.set(CONTENT_TYPE, CONTENT_PROBLEM);
  if (retryAfter !== undefined) {
    headers.set('retry-after', retryAfter);
  }
  return new Response(yield* encodeProblem(problem).pipe(Effect.orDie), { headers, status: problem.status });
});

export const causeResponse = (cause: StorefrontProblemCause, correlation: string, base: Headers) =>
  makeStorefrontProblem(cause, correlation).pipe(Effect.flatMap((problem) => problemResponse(problem, base)));

export const bodyOf = (request: Request): Effect.Effect<Option.Option<string>> => {
  const stated = Number(request.headers.get('content-length') ?? '0');
  if (!Number.isInteger(stated) || stated < 0 || stated > MOST_BODY_BYTES) {
    return Effect.succeed(Option.none());
  }
  return HttpServerRequest.fromWeb(request).text.pipe(
    Effect.timeout(BODY_TIMEOUT),
    Effect.map((text) =>
      new TextEncoder().encode(text).byteLength > MOST_BODY_BYTES ? Option.none() : Option.some(text),
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  );
};

/** The Guest continuity the owner answered, and the same answer without the reference: only the latter leaves for the browser. */
const guestlessChange = Schema.Struct({
  cartId: StorefrontSelectorSchema,
  guest: Schema.optionalKey(
    Schema.Struct({ continuity: Schema.Literals(['ISSUED', 'REPLACED_NOT_CURRENT', 'VERIFIED']) }),
  ),
  outcome: Schema.Literals(['CONFIRMED', 'CREATED', 'EMPTIED', 'REMOVED', 'UPDATED']),
  revision: Schema.Int,
});
const decodeChange = Schema.decodeUnknownResult(Schema.fromJsonString(StorefrontCartChangeResponseSchema));
const encodeGuestless = Schema.encodeUnknownResult(Schema.fromJsonString(guestlessChange));

/** A change's answer without the Guest reference, which goes to the HttpOnly cookie that keeps it. */
const keepGuest = Effect.fn('CartBff.keepGuest')(function* keep(response: Response, text: string) {
  const change = decodeChange(text).pipe(Result.getOrUndefined);
  if (change?.guest === undefined) {
    return response;
  }
  const { guest, ...rest } = change;
  const body = encodeGuestless({ ...rest, guest: { continuity: guest.continuity } }).pipe(Result.getOrUndefined);
  if (body === undefined) {
    return response;
  }
  const stripped = new Response(body, { headers: response.headers, status: response.status });
  return yield* withGuestSession(stripped, guest.guestSessionRef, guest.expiresAt);
});

/**
 * The codes by which the API reports a fault of this application's own (its credential, Channel, origin or a request it
 * built wrongly), which is nothing the customer can act on. The `422` of `ACTION_INVALID_INPUT` is the owner refusing a
 * change and is passed on; its `400` is a request this application built wrongly.
 */
const APPLICATION_FAULTS: ReadonlySet<string> = new Set([
  'ORIGIN_NOT_ALLOWED',
  'REQUEST_INVALID',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
]);

export const isApplicationFault = ({ code, status }: StorefrontProblem): boolean =>
  APPLICATION_FAULTS.has(code) || (code === 'ACTION_INVALID_INPUT' && status === 400);

/** The codes by which the API says the customer's session is over: expired, or not one it can resolve. */
export const SESSION_ENDED: ReadonlySet<string> = new Set(['CUSTOMER_SESSION_EXPIRED', 'CUSTOMER_SESSION_INVALID']);

const UNAVAILABLE = { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 } as const;
const UNCONFIRMED = { code: 'ACTION_COMMIT_UNCONFIRMED' } as const;

/** What the browser is answered when nothing of the API's own can be passed on: the request or its answer is unusable. */
const unusableCause = (
  result: Exclude<CartRelayResult, CartRelayAnswered>,
  route: CartRelayRoute,
): StorefrontProblemCause => {
  if (result.outcome === 'REFUSED') {
    return { code: 'REQUEST_INVALID' };
  }
  // A request that never left changed nothing. One that did, and whose answer is lost or unusable, may have.
  if (result.outcome === 'NOT_SENT') {
    return UNAVAILABLE;
  }
  return isChange(route) ? UNCONFIRMED : UNAVAILABLE;
};

const successResponse = Effect.fn('CartBff.successResponse')(function* success(
  result: CartRelayAnswered,
  route: CartRelayRoute,
  base: Headers,
) {
  const headers = new Headers(base);
  if (result.replayed) {
    headers.set('idempotent-replayed', 'true');
  }
  if (result.entityTag !== undefined) {
    headers.set('etag', result.entityTag);
  }
  if (result.body === undefined) {
    return new Response(null, { headers, status: result.status });
  }
  headers.set(CONTENT_TYPE, CONTENT_JSON);
  const plain = new Response(result.body, { headers, status: result.status });
  return isChange(route) ? yield* keepGuest(plain, result.body) : plain;
});

const answerOf = Effect.fn('CartBff.answerOf')(function* answerRelayed(
  result: CartRelayResult,
  route: CartRelayRoute,
  correlation: string,
  base: Headers,
) {
  if (result.outcome !== 'ANSWERED') {
    yield* Effect.logWarning('A Cart request was not answered by the Storefront API', {
      outcome: result.outcome,
      route,
    });
    return yield* causeResponse(unusableCause(result, route), correlation, base);
  }
  const { problem } = result;
  if (problem === undefined) {
    return yield* successResponse(result, route, base);
  }
  // The application's own faults are not the customer's: nothing of them is passed on.
  if (isApplicationFault(problem)) {
    yield* Effect.logWarning('The Storefront API refused this application on a Cart request', {
      code: problem.code,
      route,
    });
    return yield* causeResponse(UNAVAILABLE, correlation, base);
  }
  const refused = yield* problemResponse(problem, base, result.retryAfter);
  // A session the owner says is over is forgotten by the browser, so the next visit asks for a sign-in and not for a dead one.
  return SESSION_ENDED.has(problem.code) ? yield* withoutCustomerSession(refused) : refused;
});

/** The base of every answer of this module: the safe headers, never cached, and the correlation id the browser may quote. */
export const baseHeaders = (security: StorefrontSecurity['Service'], correlation: string): Headers => {
  const headers = applySafeHeaders(new Headers({ 'cache-control': 'no-store' }), security);
  headers.set('x-correlation-id', correlation);
  return headers;
};

/** What a request that passed the application's own boundary carries to the API. */
interface Admitted {
  readonly customer: Option.Option<Redacted.Redacted>;
  readonly guest: Option.Option<Redacted.Redacted>;
  readonly selection: StorefrontMarketSelection | undefined;
}

type Admission =
  | { readonly admitted: Admitted; readonly kind: 'ADMITTED' }
  | { readonly kind: 'REFUSED'; readonly refusal: StorefrontProblemCause };

export const selectionOf = (
  profile: ConnectionValue['profile'],
  cookies: string | null,
): StorefrontMarketSelection | undefined => {
  const chosen = selectionOfCookie(cookies);
  if (chosen !== undefined || profile.d24.marketId === undefined || profile.d24.sellingLegalEntityId === undefined) {
    return chosen;
  }
  return { marketId: profile.d24.marketId, sellingLegalEntityId: profile.d24.sellingLegalEntityId };
};

/**
 * Whether the request may reach the API at all: from an approved origin and with its anti-forgery token if it changes
 * anything, without a Market the script chose, for a Market the visitor chose, and with a customer session that is
 * usable if one was presented (it is never served as a Guest, nor is one that ended without the visitor being told).
 */
const admit = Effect.fn('CartBff.admit')(function* admitRequest(
  request: Request,
  url: URL,
  profile: ConnectionValue['profile'],
  route: BffRoute,
) {
  const verdict = yield* guardStateChange(profile, { headers: request.headers, method: request.method });
  if (!verdict.allowed) {
    yield* Effect.logInfo('A Cart change was refused at the boundary', { reason: verdict.reason });
    return { kind: 'REFUSED', refusal: { code: 'ORIGIN_NOT_ALLOWED' } } satisfies Admission;
  }
  if (url.searchParams.has('marketId') || url.searchParams.getAll('subject').length > 1) {
    return { kind: 'REFUSED', refusal: { code: 'REQUEST_INVALID' } } satisfies Admission;
  }
  const cookies = request.headers.get('cookie');
  const selection = selectionOf(profile, cookies);
  if (selection === undefined && route.route !== 'me') {
    return { kind: 'REFUSED', refusal: { code: 'MARKET_SELECTION_REQUIRED' } } satisfies Admission;
  }
  const customer = sessionOfCookie(cookies);
  if (Option.isNone(customer) && holdsCookieNamed(cookies, CUSTOMER_SESSION_COOKIE)) {
    return { kind: 'REFUSED', refusal: { code: 'CUSTOMER_SESSION_INVALID' } } satisfies Admission;
  }
  // Another part of the page (the search account) found the session over and forgot it: said here, never a Guest's Cart.
  if (Option.isNone(customer) && endedSessionUntold(cookies)) {
    return { kind: 'REFUSED', refusal: { code: 'CUSTOMER_SESSION_EXPIRED' } } satisfies Admission;
  }
  return {
    admitted: { customer, guest: guestSessionOfCookie(cookies), selection },
    kind: 'ADMITTED',
  } satisfies Admission;
});

/** The answer of a transfer that has nothing to move, as the API words it. */
const nothingToTransfer = (base: Headers) => {
  const headers = new Headers(base);
  headers.set(CONTENT_TYPE, CONTENT_JSON);
  return encodeNothing({ outcome: 'NOTHING_TO_TRANSFER' }).pipe(
    Effect.orDie,
    Effect.map((text) => new Response(text, { headers, status: 200 })),
  );
};

/** The anti-forgery token the page's script keeps and sends back; the cookie it is compared with is set beside it. */
const tokenResponse = Effect.fn('CartBff.tokenResponse')(function* tokenAnswer(
  profile: ConnectionValue['profile'],
  request: Request,
  correlation: string,
  base: Headers,
) {
  const token = yield* marketChoiceToken(profile, request.headers);
  const headers = new Headers(base);
  headers.set(CONTENT_TYPE, CONTENT_JSON);
  const kept = yield* Option.match(token, {
    onNone: () => Effect.succeed(Option.none<Response>()),
    onSome: (minted) =>
      encodeToken({ token: Redacted.value(minted) }).pipe(
        Effect.orDie,
        Effect.flatMap((text) => withMarketChoiceCookie(new Response(text, { headers, status: 200 }), minted)),
      ),
  });
  return yield* Option.match(kept, {
    onNone: () => causeResponse(UNAVAILABLE, correlation, base),
    onSome: Effect.succeed,
  });
});

const relayInputOf = (
  request: Request,
  url: URL,
  matched: BffRoute,
  admitted: Admitted,
  body: Option.Option<string>,
  correlation: string,
): CartRelayInput => ({
  body: body.pipe(
    Option.filter((text) => text !== ''),
    Option.getOrUndefined,
  ),
  correlation,
  customerSession: Option.getOrUndefined(admitted.customer),
  guestSession: Option.getOrUndefined(admitted.guest),
  idempotencyKey: request.headers.get('idempotency-key') ?? undefined,
  ifMatch: request.headers.get('if-match') ?? undefined,
  lineId: Option.getOrUndefined(matched.lineId),
  marketId: admitted.selection?.marketId,
  route: matched.route,
  sellingLegalEntityId: admitted.selection?.sellingLegalEntityId,
  subject: url.searchParams.get('subject') ?? undefined,
});

/**
 * Answers a request for one of the Cart routes, or none when the request is not one. Nothing here reaches the Storefront
 * API unless the host is approved, a change comes from an approved origin with its anti-forgery token, and the visitor
 * has a Market of their own selection.
 */
export const answerCartBff = Effect.fn('CartBff.answer')(function* answerCart(request: Request) {
  const url = new URL(request.url);
  const matched = cartRouteOf(request.method, url.pathname);
  const asksForToken = request.method === 'GET' && url.pathname === cartBffPath.token;
  if (Option.isNone(matched) && !asksForToken) {
    return Option.none<Response>();
  }
  const { profile } = yield* StorefrontConnection;
  const security = yield* StorefrontSecurity;
  const correlation = yield* newCorrelation;
  const base = baseHeaders(security, correlation);
  const host = hostOfRequest(profile, request.headers);
  if (host === undefined || !profile.approvedHosts.some((approved) => approved.host === host)) {
    return Option.some(new Response(null, { headers: base, status: 404 }));
  }
  // The page's script asks for its anti-forgery token here before its first change; the API is asked nothing.
  if (Option.isNone(matched)) {
    return Option.some(yield* tokenResponse(profile, request, correlation, base));
  }
  const admission = yield* admit(request, url, profile, matched.value);
  if (admission.kind === 'REFUSED') {
    const refused = yield* causeResponse(admission.refusal, correlation, base);
    return Option.some(
      SESSION_ENDED.has(admission.refusal.code)
        ? yield* withoutEndedSessionMark(yield* withoutCustomerSession(refused), request.headers.get('cookie'))
        : refused,
    );
  }
  // A transfer moves a Guest Cart into a signed-in customer's: with only one of the two sessions there is nothing to
  // move, so the API is not asked and a pure Guest never meets its refusal of a request with no customer session.
  const { customer, guest } = admission.admitted;
  if (matched.value.route === 'transfer' && !(Option.isSome(customer) && Option.isSome(guest))) {
    return Option.some(yield* nothingToTransfer(base));
  }
  const body = request.method === 'GET' ? Option.none<string>() : yield* bodyOf(request);
  if (request.method !== 'GET' && Option.isNone(body)) {
    return Option.some(yield* causeResponse({ code: 'REQUEST_TOO_LARGE' }, correlation, base));
  }
  const relayed = yield* (yield* CartRelay).relay(
    relayInputOf(request, url, matched.value, admission.admitted, body, correlation),
  );
  return Option.some(yield* answerOf(relayed, matched.value.route, correlation, base));
});
