import {
  guardStateChange,
  hostOfRequest,
  sessionOfCookie,
  withCustomerSession,
  withoutCustomerSession,
  withoutEndedSessionMark,
} from '@app/storefront-foundation/bff';
import { PortalSessionRelay } from '@app/storefront-foundation/d24';
import type { PortalSignInResult } from '@app/storefront-foundation/d24';
import { StorefrontConnection } from '@app/storefront-foundation/host/deployment';
import { Effect, Option, Result, Schema } from 'effect';

import { cartBffPath } from '../cart/cart-bff-paths.ts';
import {
  SessionStateSchema,
  SignInAnswerSchema,
  SignInRequestSchema,
  SignOutAnswerSchema,
} from '../session/session-wire.ts';
import type { SignInAnswer, SignInReason } from '../session/session-wire.ts';
import { baseHeaders, bodyOf, causeResponse } from './cart-bff.ts';
import { newCorrelation } from './request-identity-seam.ts';
import { StorefrontSecurity } from './storefront-security.ts';

/*
 * The customer's session routes of the application's own backend (E29 #1998): sign in and sign out over the existing
 * Commerce Portal Auth of Customer Context, no auth system of its own. Each call is exactly one request of the portal,
 * relayed by the foundation's `PortalSessionRelay`; nothing is decided here beyond the application's own boundary (the
 * approved host and, for a change, the approved origin and the anti-forgery token). The portal's session token goes to
 * an HttpOnly cookie and nowhere else: no answer, log line or error of this module holds it, or the password.
 */

const CONTENT_TYPE = 'content-type';
const JSON_TYPE = 'application/json; charset=utf-8';

const decodeSignIn = Schema.decodeUnknownResult(Schema.fromJsonString(SignInRequestSchema), {
  onExcessProperty: 'error',
});
const encodeAnswer = Schema.encodeUnknownEffect(Schema.fromJsonString(SignInAnswerSchema));
const encodeSignedOut = Schema.encodeUnknownEffect(Schema.fromJsonString(SignOutAnswerSchema));
const encodeState = Schema.encodeUnknownEffect(Schema.fromJsonString(SessionStateSchema));

const statusOfRefusal = {
  ACCOUNT_DISABLED: 403,
  AUTHENTICATION_FAILED: 401,
  INVALID: 400,
  MFA_NOT_SUPPORTED: 403,
  RATE_LIMITED: 429,
  SESSION_LIMIT_REACHED: 403,
  VERIFICATION_REQUIRED: 403,
} as const satisfies Record<SignInReason, number>;

const jsonResponse = (text: string, status: number, base: Headers): Response => {
  const headers = new Headers(base);
  headers.set(CONTENT_TYPE, JSON_TYPE);
  return new Response(text, { headers, status });
};

/** What the visitor is told of a sign-in that did not succeed: the portal's refusals as theirs, anything else as an outage. */
const wireOf = (result: Exclude<PortalSignInResult, { outcome: 'SIGNED_IN' }>): SignInAnswer => {
  if (result.outcome !== 'REFUSED') {
    return { outcome: 'UNAVAILABLE' };
  }
  const refused = { outcome: 'REFUSED', reason: result.reason } as const;
  return result.retryAfterSeconds === undefined ? refused : { ...refused, retryAfterSeconds: result.retryAfterSeconds };
};

const answerOfSignIn = Effect.fn('SessionBff.answerOfSignIn')(function* answerSignIn(
  result: PortalSignInResult,
  base: Headers,
) {
  if (result.outcome === 'SIGNED_IN') {
    const plain = jsonResponse(yield* encodeAnswer({ outcome: 'SIGNED_IN' }).pipe(Effect.orDie), 200, base);
    return yield* withCustomerSession(plain, result.session, result.expiresAt);
  }
  const wire = wireOf(result);
  const status = wire.outcome === 'REFUSED' ? statusOfRefusal[wire.reason] : 503;
  const response = jsonResponse(yield* encodeAnswer(wire).pipe(Effect.orDie), status, base);
  if (wire.outcome === 'REFUSED' && wire.retryAfterSeconds !== undefined) {
    response.headers.set('retry-after', String(wire.retryAfterSeconds));
  }
  return response;
});

const signIn = Effect.fn('SessionBff.signIn')(function* signInOnce(
  request: Request,
  correlation: string,
  base: Headers,
) {
  const body = yield* bodyOf(request);
  const credentials = body.pipe(
    Option.getOrElse(() => ''),
    decodeSignIn,
  );
  const origin = request.headers.get('origin');
  if (Result.isFailure(credentials) || origin === null) {
    return yield* causeResponse({ code: 'REQUEST_INVALID' }, correlation, base);
  }
  const relay = yield* PortalSessionRelay;
  const result = yield* relay.signIn({
    email: credentials.success.email,
    origin,
    password: credentials.success.password,
  });
  if (result.outcome === 'UNAVAILABLE') {
    yield* Effect.logWarning('The portal could not be used for a sign-in');
  }
  const answered = yield* answerOfSignIn(result, base);
  return result.outcome === 'SIGNED_IN'
    ? yield* withoutEndedSessionMark(answered, request.headers.get('cookie'))
    : answered;
});

const signOut = Effect.fn('SessionBff.signOut')(function* signOutOnce(request: Request, base: Headers) {
  const session = sessionOfCookie(request.headers.get('cookie'));
  const origin = request.headers.get('origin') ?? '';
  const relay = yield* PortalSessionRelay;
  const revoked = yield* Option.match(session, {
    onNone: () => Effect.succeed(false),
    onSome: (held) =>
      relay.signOut({ origin, session: held }).pipe(Effect.map(({ outcome }) => outcome === 'SIGNED_OUT')),
  });
  if (Option.isSome(session) && !revoked) {
    yield* Effect.logWarning('The portal did not confirm that a session was ended');
  }
  const answered = jsonResponse(
    yield* encodeSignedOut({ outcome: 'SIGNED_OUT', revoked }).pipe(Effect.orDie),
    200,
    base,
  );
  return yield* withoutCustomerSession(answered);
});

/**
 * Answers a request for the session route, or none when the request is not one. It never reaches the portal unless the
 * host is approved and a change comes from an approved origin with its anti-forgery token.
 */
export const answerSessionBff = Effect.fn('SessionBff.answer')(function* answerSession(request: Request) {
  const url = new URL(request.url);
  if (url.pathname !== cartBffPath.session) {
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
  if (request.method === 'GET') {
    const signedIn = Option.isSome(sessionOfCookie(request.headers.get('cookie')));
    return Option.some(jsonResponse(yield* encodeState({ signedIn }).pipe(Effect.orDie), 200, base));
  }
  if (request.method !== 'POST' && request.method !== 'DELETE') {
    const headers = new Headers(base);
    headers.set('allow', 'DELETE, GET, POST');
    return Option.some(new Response(null, { headers, status: 405 }));
  }
  const verdict = yield* guardStateChange(profile, { headers: request.headers, method: request.method });
  if (!verdict.allowed) {
    yield* Effect.logInfo('A session change was refused at the boundary', { reason: verdict.reason });
    return Option.some(yield* causeResponse({ code: 'ORIGIN_NOT_ALLOWED' }, correlation, base));
  }
  return Option.some(
    request.method === 'POST' ? yield* signIn(request, correlation, base) : yield* signOut(request, base),
  );
});
