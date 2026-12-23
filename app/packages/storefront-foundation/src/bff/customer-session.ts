import '../d24/server-only.ts';
import { Context, Effect, Layer, Option, Redacted } from 'effect';

import { CUSTOMER_SESSION_COOKIE } from './cookie-names.ts';
import { readCookie } from './cookies.ts';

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

/** The session a request's own cookie carries, if it carries exactly one valid one; anything else is no session. */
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

export interface CustomerSessionService {
  /** The signed-in visitor's session, if the request has one. A Guest has none; that is not a failure. */
  readonly read: (headers: Headers) => Effect.Effect<Option.Option<Redacted.Redacted>>;
}

/**
 * Where a signed-in visitor's session comes from. Public reads never ask it and never carry what it returns; only a
 * protected read does, and one that finds none is refused, never answered as a Guest.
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
