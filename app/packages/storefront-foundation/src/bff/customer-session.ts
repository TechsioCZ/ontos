import '../d24/server-only.ts';
import { Context, DateTime, Duration, Effect, Layer, Option, Redacted } from 'effect';

import { CUSTOMER_SESSION_COOKIE, CUSTOMER_SESSION_ENDED_COOKIE } from './cookie-names.ts';
import { cookieAttributes, readCookie, withCookie } from './cookies.ts';

/**
 * What a session reference may look like: URL-safe and Base64 characters, 8 to 1024 of them. The value is sent to the
 * API as a header, so anything that could end the header or start another (a control character, a space, an escape that
 * decodes to one) is no session at all.
 */
const SESSION_VALUE = /^[\w.~+/=-]{8,1024}$/u;

// A portal credential is exactly one Cookie pair. Only its token's Base64 punctuation may be escaped.
const portalSession = /^(?:__Secure-)?commerce-portal\.session_token=(?:[\w.~+/=-]|%2B|%2F|%3D){8,1024}$/u;
const decodePortal = Option.liftThrowable(decodeURIComponent);

/** Whether a text is shaped like a session reference, and so safe to send as a header value. */
export const isSessionReference = (value: string): boolean => SESSION_VALUE.test(value) || portalSession.test(value);

/**
 * The session a request's own cookie carries, if it carries exactly one valid one; anything else is no session. The
 * cookie is written percent-encoded (a session holds `=`); the session is what it decodes to, if that is shaped as one.
 */
export const sessionOfCookie = (header: string | null): Option.Option<Redacted.Redacted> => {
  const read = readCookie(header, CUSTOMER_SESSION_COOKIE);
  if (read.outcome !== 'PRESENT') {
    return Option.none();
  }
  const raw = Redacted.value(read.value);
  if (SESSION_VALUE.test(raw)) {
    return Option.some(read.value);
  }
  return decodePortal(raw).pipe(
    Option.filter((pair) => portalSession.test(pair) && encodeURIComponent(pair) === raw),
    Option.map(Redacted.make),
  );
};

/** The longest the customer's session cookie is kept, whatever expiry the portal states. */
const LONGEST_KEPT = Duration.days(30);

/**
 * Whether the browser forgot a session that ended without the visitor having been told: whoever acts next for them must
 * say so, and must not serve them as a Guest who never signed in.
 */
export const endedSessionUntold = (header: string | null): boolean =>
  readCookie(header, CUSTOMER_SESSION_ENDED_COOKIE).outcome !== 'ABSENT';

/** The response that keeps the end of a session until the visitor is told: written where a session is forgotten silently. */
export const withEndedSessionMark = Effect.fn('StorefrontBff.withEndedSessionMark')(function* mark(response: Response) {
  const marked = yield* withCookie(response, CUSTOMER_SESSION_ENDED_COOKIE, '1', cookieAttributes);
  return Option.getOrElse(marked, () => response);
});

/** The response after which nothing is left to tell, if the request held the mark: the visitor was told, or signed in again. */
export const withoutEndedSessionMark = Effect.fn('StorefrontBff.withoutEndedSessionMark')(function* unmark(
  response: Response,
  header: string | null,
) {
  if (!endedSessionUntold(header)) {
    return response;
  }
  const cleared = yield* withCookie(response, CUSTOMER_SESSION_ENDED_COOKIE, '', {
    ...cookieAttributes,
    maxAge: Duration.zero,
  });
  return Option.getOrElse(cleared, () => response);
});

/**
 * The response with the customer's session, which the portal just issued, kept in an `HttpOnly` cookie, so no script of the
 * page ever reads it, for no longer than the portal's own expiry (at most 30 days); a session without a stated expiry
 * lasts as long as the browser's own. A value that is not shaped as a session reference keeps nothing.
 */
export const withCustomerSession = Effect.fn('StorefrontBff.withCustomerSession')(function* keep(
  response: Response,
  session: Redacted.Redacted,
  expiresAt?: DateTime.Utc,
) {
  const value = Redacted.value(session);
  if (!isSessionReference(value)) {
    return response;
  }
  const now = yield* DateTime.now;
  const left = Option.fromUndefinedOr(expiresAt).pipe(
    Option.map((at) => Duration.millis(DateTime.toEpochMillis(at) - DateTime.toEpochMillis(now))),
  );
  if (Option.isSome(left) && Duration.isLessThan(left.value, Duration.seconds(1))) {
    return response;
  }
  const maxAge = left.pipe(Option.map((remaining) => Duration.min(remaining, LONGEST_KEPT)));
  const kept = yield* withCookie(response, CUSTOMER_SESSION_COOKIE, value, {
    ...cookieAttributes,
    ...Option.match(maxAge, { onNone: () => ({}), onSome: (age) => ({ maxAge: age }) }),
  });
  return Option.getOrElse(kept, () => response);
});

/** The response that makes the browser forget the customer's session: the Guest's own cookie is not touched. */
export const withoutCustomerSession = Effect.fn('StorefrontBff.withoutCustomerSession')(function* forget(
  response: Response,
) {
  const cleared = yield* withCookie(response, CUSTOMER_SESSION_COOKIE, '', {
    ...cookieAttributes,
    maxAge: Duration.zero,
  });
  return Option.getOrElse(cleared, () => response);
});

export interface CustomerSessionService {
  /** The signed-in visitor's session, if the request has one. A Guest has none; that is not a failure. */
  readonly read: (headers: Headers) => Effect.Effect<Option.Option<Redacted.Redacted>>;
}

/**
 * Where a signed-in visitor's session comes from. Public reads never ask it and never carry what it returns; only a
 * protected read does, and one that finds none is refused, never answered as a Guest. Signing in is another issue's
 * work (E29 #1998): the application's own backend issues it from the portal's answer (`withCustomerSession`).
 */
export class CustomerSessionPort extends Context.Service<CustomerSessionPort, CustomerSessionService>()(
  '@app/storefront-foundation/bff/customer-session/CustomerSessionPort',
) {
  /** Every visitor is a Guest. */
  static readonly guestsOnly = Layer.succeed(CustomerSessionPort, { read: () => Effect.succeed(Option.none()) });

  /**
   * The session the browser holds in its `__Host-ontos-session` cookie; an opaque value this library never interprets beyond
   * its shape. A cookie sent twice, or one that is not a plain session reference, is no session.
   */
  static readonly fromCookie = Layer.succeed(CustomerSessionPort, {
    read: (headers) => Effect.succeed(sessionOfCookie(headers.get('cookie'))),
  });
}
