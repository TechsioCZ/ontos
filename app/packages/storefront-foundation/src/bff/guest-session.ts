import '../d24/server-only.ts';
import { StorefrontGuestSessionRefSchema } from '@app/commerce-storefront-api-contracts/request-headers';
import { DateTime, Duration, Effect, Option, Redacted, Schema } from 'effect';

import { GUEST_SESSION_COOKIE } from './cookie-names.ts';
import { cookieAttributes, readCookie, withCookie } from './cookies.ts';

const isGuestReference = Schema.is(StorefrontGuestSessionRefSchema);

/** The longest a Guest session cookie is kept, whatever expiry the owner states. */
const LONGEST_KEPT = Duration.days(30);

/**
 * The Guest session reference the request's own cookie carries: exactly one cookie, shaped as the owner issues it.
 * Anything else is no Guest session, so a value that is not a reference never reaches a header of the API.
 */
export const guestSessionOfCookie = (header: string | null): Option.Option<Redacted.Redacted> => {
  const read = readCookie(header, GUEST_SESSION_COOKIE);
  // The cookie is written percent-encoded (a reference holds colons); the reference is what it decodes to, if it is one.
  const decoded =
    read.outcome === 'PRESENT'
      ? read.value.pipe(Redacted.value, Option.liftThrowable(decodeURIComponent))
      : Option.none<string>();
  return decoded.pipe(Option.filter(isGuestReference), Option.map(Redacted.make));
};

/**
 * The response with the Guest session reference the owner just issued kept in an `HttpOnly` cookie, so no script of the
 * page ever reads it, for no longer than the owner's own expiry (at most 30 days). A reference that is not one, or an
 * expiry that is not a time or already past, keeps nothing and the response stays as it was.
 */
export const withGuestSession = Effect.fn('StorefrontBff.withGuestSession')(function* keep(
  response: Response,
  reference: string,
  expiresAt: string,
) {
  const expiry = DateTime.make(expiresAt);
  const now = yield* DateTime.now;
  if (!isGuestReference(reference) || Option.isNone(expiry)) {
    return response;
  }
  const left = Duration.millis(DateTime.toEpochMillis(expiry.value) - DateTime.toEpochMillis(now));
  if (Duration.isLessThan(left, Duration.seconds(1))) {
    return response;
  }
  const kept = yield* withCookie(response, GUEST_SESSION_COOKIE, reference, {
    ...cookieAttributes,
    maxAge: Duration.min(left, LONGEST_KEPT),
  });
  return Option.getOrElse(kept, () => response);
});
