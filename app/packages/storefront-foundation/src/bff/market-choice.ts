/**
 * A visitor's choice among the Markets the owner offers them (IC-01). The page that offers them is the application's; here
 * are the two things it must not do its own way: the form's anti-forgery token, and what a submitted choice changes. A
 * submission changes one thing, the visitor's own Market cookie, and no choice is ever made for them: the Market owner
 * decides on the next request whether the chosen one may be used.
 */
import '../d24/server-only.ts';
import type { StorefrontMarketSelection } from '@app/storefront-url-contracts';
import { Effect, Option, Redacted } from 'effect';
import { HttpServerRequest } from 'effect/http';

import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { CSRF_COOKIE } from './cookie-names.ts';
import { cookieAttributes, readCookie, withCookie } from './cookies.ts';
import { CsrfTokens } from './csrf-token.ts';
import { MARKET_SELECTION_COOKIE, marketCookieValue, selectionOfValue } from './market-selection.ts';
import { answer } from './release-gate.ts';
import { hostOfRequest } from './request-context.ts';
import { CSRF_HEADER, csrfBindingOf, guardStateChange } from './request-guard.ts';
import { applySafeHeaders } from './security-headers.ts';
import type { SecurityHeaderOptions } from './security-headers.ts';

/** The one field a choice form submits: the button the visitor pressed. */
export const MARKET_CHOICE_FIELD = 'market';

/**
 * What the button of one Market submits: the form's token, a space, and the Market as the cookie holds it. The token has
 * no space, so the first one parts the two, and the form needs no field of its own for the token.
 */
export const marketChoiceValue = (token: Redacted.Redacted, selection: StorefrontMarketSelection): string =>
  `${Redacted.value(token)} ${marketCookieValue(selection)}`;

const FORM_TYPE = 'application/x-www-form-urlencoded';
/** Far more than a token and a Market take, and far less than would be worth holding for a stranger. */
const MOST_BYTES = 2048;
const BODY_TIMEOUT = '5 seconds';

/**
 * The token a page holds; none for a request of no approved host. A visitor who already holds a token that is still good
 * for this host and session is given that one again: a new token overwrites the one cookie every tab shares, so a tab
 * that asked earlier would be refused on its first change (#2002). The token stays bound to host and session and the
 * cookie is still compared with the header, so nothing a sibling host plants, or another session holds, is carried over.
 */
export const marketChoiceToken = Effect.fn('StorefrontBff.marketChoiceToken')(function* token(
  profile: StorefrontDeploymentProfile,
  headers: Headers,
) {
  const binding = csrfBindingOf(profile, headers);
  if (binding === undefined) {
    return Option.none<Redacted.Redacted>();
  }
  const tokens = yield* CsrfTokens;
  const held = readCookie(headers.get('cookie'), CSRF_COOKIE);
  if (held.outcome === 'PRESENT' && (yield* tokens.verify(Redacted.value(held.value), binding))) {
    return Option.some(held.value);
  }
  return Option.some(yield* tokens.mint(binding));
});

/**
 * The choice page with the cookie its token is compared with. A script of the storefront reads that cookie to send it
 * as a header, so it is the one cookie that is not `HttpOnly`.
 */
export const withMarketChoiceCookie = (
  response: Response,
  token: Redacted.Redacted,
): Effect.Effect<Option.Option<Response>> =>
  withCookie(response, CSRF_COOKIE, Redacted.value(token), { ...cookieAttributes, httpOnly: false });

const bodyOf = (request: Request): Effect.Effect<Option.Option<URLSearchParams>> => {
  const stated = Number(request.headers.get('content-length') ?? Number.NaN);
  if (!Number.isInteger(stated) || stated < 0 || stated > MOST_BYTES) {
    return Effect.succeed(Option.none());
  }
  return HttpServerRequest.fromWeb(request).text.pipe(
    Effect.timeout(BODY_TIMEOUT),
    Effect.map((text) => (text.length > MOST_BYTES ? Option.none() : Option.some(new URLSearchParams(text)))),
    Effect.orElseSucceed(() => Option.none()),
  );
};

/**
 * What a `POST` of the choice form is answered: the chosen Market kept in the visitor's cookie and the same address asked
 * again (303). Anything else changes nothing: another host is an absent address, another kind of body is a method this
 * storefront does not take, and a submission of another origin or without the token of this host and session is forbidden
 * (`guardStateChange`, which reads the token where a script would send it, so the submitted one is put there).
 */
export const chooseMarket = Effect.fn('StorefrontBff.chooseMarket')(function* choose(
  profile: StorefrontDeploymentProfile,
  request: Request,
  security: SecurityHeaderOptions = {},
) {
  const { method } = request;
  const host = hostOfRequest(profile, request.headers);
  const approved = profile.approvedHosts.find((entry) => entry.host === host);
  if (approved === undefined) {
    return answer(method, 404, {}, security);
  }
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== FORM_TYPE) {
    return answer(method, 405, { allow: 'GET, HEAD' }, security);
  }
  const body = yield* bodyOf(request);
  if (Option.isNone(body)) {
    return answer(method, 400, {}, security);
  }
  const fields = body.value;
  const [token = '', ...market] = (fields.get(MARKET_CHOICE_FIELD) ?? '').split(' ');
  const headers = new Headers(request.headers);
  headers.set(CSRF_HEADER, token);
  const verdict = yield* guardStateChange(profile, { headers, method });
  if (!verdict.allowed) {
    yield* Effect.logInfo('A submitted Market choice was refused', { reason: verdict.reason });
    return answer(method, 403, {}, security);
  }
  const selection = selectionOfValue(market.join(' '));
  if (selection === undefined) {
    return answer(method, 400, {}, security);
  }
  // The address is rebuilt on the approved origin, so a path that reads as another authority leads nowhere else.
  const { pathname, search } = new URL(request.url);
  const redirected = applySafeHeaders(new Headers({ location: `${approved.origin}${pathname}${search}` }), security);
  const chosen = yield* withCookie(
    new Response(null, { headers: redirected, status: 303 }),
    MARKET_SELECTION_COOKIE,
    marketCookieValue(selection),
    cookieAttributes,
  );
  return Option.getOrElse(chosen, () => answer(method, 400, {}, security));
});
