import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts/problems';
import {
  CUSTOMER_SESSION_COOKIE,
  endedSessionUntold,
  guardStateChange,
  guestSessionOfCookie,
  hostOfRequest,
  sessionOfCookie,
  withoutCustomerSession,
  withoutEndedSessionMark,
} from '@app/storefront-foundation/bff';
import { StorefrontConnection } from '@app/storefront-foundation/host/deployment';
import type { ConnectionValue } from '@app/storefront-foundation/host/deployment';
import { Effect, Option } from 'effect';

import { CART_BFF_PREFIX } from '../cart/cart-bff-paths.ts';
import {
  baseHeaders,
  bodyOf,
  causeResponse,
  holdsCookieNamed,
  isApplicationFault,
  problemResponse,
  selectionOf,
  SESSION_ENDED,
} from './cart-bff.ts';
import { CheckoutRelay } from './checkout-relay.ts';
import type { CheckoutRelayInput, CheckoutRelayResult, CheckoutRelayRoute } from './checkout-relay.ts';
import { newCorrelation } from './request-identity-seam.ts';
import { StorefrontSecurity } from './storefront-security.ts';

/*
 * The Checkout routes of the application's own backend (E33 #2171, #2172; ADR-0037, ADR-0041). The browser calls these
 * and only these; each is exactly one request of the Storefront API, relayed by `CheckoutRelay`. This module decides
 * nothing of the purchase, reads nothing else and never joins two answers. It adds the application's own boundary, the
 * same as the Cart routes': the approved host, and for a change the approved origin and the anti-forgery token; the
 * Market of the visitor's own selection; the customer's session or the Guest reference from their HttpOnly cookies (a
 * customer session that was presented is never served as a Guest); and what leaves for the browser: the owner's declared
 * answer, the revision as ETag, never a token, a session or a Guest reference.
 */

const CONTENT_JSON = 'application/json; charset=utf-8';

const FIXED_ROUTES = new Map<string, CheckoutRelayRoute>([
  ['GET /checkouts/current', 'read'],
  ['POST /checkouts/current/price-consent', 'consent-price'],
  ['POST /checkouts/current/submissions', 'submit'],
  ['PUT /checkouts/current/choices', 'review'],
]);
const SUBMISSION_ADDRESS = /^\/checkouts\/(?<cart>[^/]+)\/submissions\/(?<submission>[^/]+)$/u;

interface CheckoutBffRoute {
  readonly route: CheckoutRelayRoute;
  readonly submission?: { readonly cartId: string; readonly submissionId: string };
}

const decoded = Option.liftThrowable(decodeURIComponent);

/** The relayed route a method and an address name; none for anything else. */
export const checkoutRouteOf = (method: string, pathname: string): Option.Option<CheckoutBffRoute> => {
  if (!pathname.startsWith(`${CART_BFF_PREFIX}/checkouts/`)) {
    return Option.none();
  }
  const path = pathname.slice(CART_BFF_PREFIX.length);
  const verb = method.toUpperCase();
  const fixed = Option.fromUndefinedOr(FIXED_ROUTES.get(`${verb} ${path}`));
  if (Option.isSome(fixed) || verb !== 'GET') {
    return fixed.pipe(Option.map((route) => ({ route })));
  }
  const groups = SUBMISSION_ADDRESS.exec(path)?.groups;
  return Option.all({
    cartId: Option.fromUndefinedOr(groups?.['cart']).pipe(Option.flatMap(decoded)),
    submissionId: Option.fromUndefinedOr(groups?.['submission']).pipe(Option.flatMap(decoded)),
  }).pipe(Option.map((submission) => ({ route: 'submission' as const, submission })));
};

const isChange = (route: CheckoutRelayRoute) => route !== 'read' && route !== 'submission';

const UNAVAILABLE = { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 } as const;
const UNCONFIRMED = { code: 'ACTION_COMMIT_UNCONFIRMED' } as const;

/** What the browser is answered when nothing of the API's own can be passed on. */
const unusableCause = (
  result: Exclude<CheckoutRelayResult, { readonly outcome: 'ANSWERED' }>,
  route: CheckoutRelayRoute,
): StorefrontProblemCause => {
  if (result.outcome === 'REFUSED') {
    return { code: 'REQUEST_INVALID' };
  }
  // A request that never left changed nothing; one whose answer is lost or unusable may have.
  if (result.outcome === 'NOT_SENT') {
    return UNAVAILABLE;
  }
  return isChange(route) ? UNCONFIRMED : UNAVAILABLE;
};

const answerOf = Effect.fn('CheckoutBff.answerOf')(function* answerRelayed(
  result: CheckoutRelayResult,
  route: CheckoutRelayRoute,
  correlation: string,
  base: Headers,
) {
  if (result.outcome !== 'ANSWERED') {
    yield* Effect.logWarning('A Checkout request was not answered by the Storefront API', {
      outcome: result.outcome,
      route,
    });
    return yield* causeResponse(unusableCause(result, route), correlation, base);
  }
  const { problem } = result;
  if (problem === undefined) {
    const headers = new Headers(base);
    if (result.replayed) {
      headers.set('idempotent-replayed', 'true');
    }
    if (result.entityTag !== undefined) {
      headers.set('etag', result.entityTag);
    }
    headers.set('content-type', CONTENT_JSON);
    return new Response(result.body ?? null, { headers, status: result.status });
  }
  // The application's own faults are not the customer's: nothing of them is passed on.
  if (isApplicationFault(problem)) {
    yield* Effect.logWarning('The Storefront API refused this application on a Checkout request', {
      code: problem.code,
      route,
    });
    return yield* causeResponse(UNAVAILABLE, correlation, base);
  }
  const refused = yield* problemResponse(problem, base, result.retryAfter);
  return SESSION_ENDED.has(problem.code) ? yield* withoutCustomerSession(refused) : refused;
});

type Admission =
  | {
      readonly input: Omit<CheckoutRelayInput, 'body' | 'correlation' | 'route' | 'submission'>;
      readonly kind: 'ADMITTED';
    }
  | { readonly kind: 'REFUSED'; readonly refusal: StorefrontProblemCause };

/** Whether the request may reach the API at all; the same boundary as the Cart routes'. */
const admit = Effect.fn('CheckoutBff.admit')(function* admitRequest(
  request: Request,
  url: URL,
  profile: ConnectionValue['profile'],
) {
  const verdict = yield* guardStateChange(profile, { headers: request.headers, method: request.method });
  if (!verdict.allowed) {
    yield* Effect.logInfo('A Checkout change was refused at the boundary', { reason: verdict.reason });
    return { kind: 'REFUSED', refusal: { code: 'ORIGIN_NOT_ALLOWED' } } satisfies Admission;
  }
  if (url.searchParams.has('marketId') || url.searchParams.getAll('subject').length > 1) {
    return { kind: 'REFUSED', refusal: { code: 'REQUEST_INVALID' } } satisfies Admission;
  }
  const cookies = request.headers.get('cookie');
  const selection = selectionOf(profile, cookies);
  if (selection === undefined) {
    return { kind: 'REFUSED', refusal: { code: 'MARKET_SELECTION_REQUIRED' } } satisfies Admission;
  }
  const customer = sessionOfCookie(cookies);
  if (Option.isNone(customer) && holdsCookieNamed(cookies, CUSTOMER_SESSION_COOKIE)) {
    return { kind: 'REFUSED', refusal: { code: 'CUSTOMER_SESSION_INVALID' } } satisfies Admission;
  }
  if (Option.isNone(customer) && endedSessionUntold(cookies)) {
    return { kind: 'REFUSED', refusal: { code: 'CUSTOMER_SESSION_EXPIRED' } } satisfies Admission;
  }
  return {
    input: {
      customerSession: Option.getOrUndefined(customer),
      guestSession: Option.getOrUndefined(guestSessionOfCookie(cookies)),
      idempotencyKey: request.headers.get('idempotency-key') ?? undefined,
      ifMatch: request.headers.get('if-match') ?? undefined,
      marketId: selection.marketId,
      sellingLegalEntityId: selection.sellingLegalEntityId,
      subject: url.searchParams.get('subject') ?? undefined,
    },
    kind: 'ADMITTED',
  } satisfies Admission;
});

/**
 * Answers a request for one of the Checkout routes, or none when the request is not one. Nothing reaches the Storefront
 * API unless the host is approved, a change comes from an approved origin with its anti-forgery token, and the visitor
 * has a Market of their own selection.
 */
export const answerCheckoutBff = Effect.fn('CheckoutBff.answer')(function* answerCheckout(request: Request) {
  const url = new URL(request.url);
  const matched = checkoutRouteOf(request.method, url.pathname);
  if (Option.isNone(matched)) {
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
  const admission = yield* admit(request, url, profile);
  if (admission.kind === 'REFUSED') {
    const refused = yield* causeResponse(admission.refusal, correlation, base);
    return Option.some(
      SESSION_ENDED.has(admission.refusal.code)
        ? yield* withoutEndedSessionMark(yield* withoutCustomerSession(refused), request.headers.get('cookie'))
        : refused,
    );
  }
  const { route, submission } = matched.value;
  const body = request.method === 'GET' ? Option.none<string>() : yield* bodyOf(request);
  if (request.method !== 'GET' && Option.isNone(body)) {
    return Option.some(yield* causeResponse({ code: 'REQUEST_TOO_LARGE' }, correlation, base));
  }
  const revision = url.searchParams.get('revision') ?? '';
  const relayed = yield* (yield* CheckoutRelay).relay({
    ...admission.input,
    body: body.pipe(
      Option.filter((text) => text !== ''),
      Option.getOrUndefined,
    ),
    correlation,
    route,
    submission: submission === undefined ? undefined : { ...submission, revision },
  });
  return Option.some(yield* answerOf(relayed, route, correlation, base));
});
