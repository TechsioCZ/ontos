import '../d24/server-only.ts';
import { Duration, Effect, Option, Redacted, Result } from 'effect';
import { Cookies, HttpServerResponse } from 'effect/http';

import { withOptional } from '../optional-key.ts';

/**
 * The one cookie attribute set the storefront backend sets: no Domain (so host-only), Secure, HttpOnly, Lax, `/`. A cookie is
 * removed only by a `Set-Cookie` whose name, host and path match, so everything that sets or removes one uses this set.
 */
export const cookieAttributes = { httpOnly: true, path: '/', sameSite: 'lax', secure: true } as const;

const serialized = (
  name: string,
  value: string,
  options: { readonly httpOnly: boolean; readonly maxAge?: Duration.Duration },
): Result.Result<string, Cookies.CookiesError> =>
  Result.map(
    Cookies.makeCookie(
      name,
      value,
      withOptional({ ...cookieAttributes, httpOnly: options.httpOnly }, 'maxAge', options.maxAge),
    ),
    Cookies.serializeCookie,
  );

const maxAgeOf = (seconds: number | undefined): Duration.Duration | undefined =>
  seconds === undefined ? undefined : Duration.seconds(seconds);

/** The `Set-Cookie` value of a cookie the browser keeps for this host only and no script can read. */
export const setCookie = (
  name: string,
  value: Redacted.Redacted,
  maxAgeSeconds?: number,
): Result.Result<string, Cookies.CookiesError> =>
  serialized(name, Redacted.value(value), withOptional({ httpOnly: true }, 'maxAge', maxAgeOf(maxAgeSeconds)));

/**
 * The `Set-Cookie` value of a cookie the page's own script has to read, which is the anti-forgery token's: the script
 * copies it into the header that the double submit compares. Everything else about it is as `setCookie`'s.
 */
export const setScriptReadableCookie = (
  name: string,
  value: Redacted.Redacted,
  maxAgeSeconds?: number,
): Result.Result<string, Cookies.CookiesError> =>
  serialized(name, Redacted.value(value), withOptional({ httpOnly: false }, 'maxAge', maxAgeOf(maxAgeSeconds)));

/** A cookie that removes one: the same attributes, an empty value and an immediate end. */
export const clearCookie = (name: string): Result.Result<string, Cookies.CookiesError> =>
  serialized(name, '', { httpOnly: true, maxAge: Duration.zero });

/** A cookie name is an RFC 9110 token. */
const COOKIE_NAME = /^[\w!#$%&'*+.^`|~-]+$/u;
/** A cookie value is printable ASCII without space, quote, comma, semicolon or backslash: RFC 6265 cookie-octets. */
const COOKIE_VALUE = /^[\u0021-\u007E]*$/u;
const FORBIDDEN_IN_VALUE = /["\\,;]/u;

const isCookieValue = (value: string): boolean => COOKIE_VALUE.test(value) && !FORBIDDEN_IN_VALUE.test(value);

/** What the request's `Cookie` header says of one name: a cookie sent twice is ambiguous, never resolved by position. */
export type CookieRead =
  | { readonly outcome: 'ABSENT' }
  | { readonly outcome: 'DUPLICATE' }
  | { readonly outcome: 'PRESENT'; readonly value: Redacted.Redacted };

/** The pairs of a `Cookie` header as the browser sent them; a pair that is not a plain cookie is dropped. */
const pairsOf = (header: string | null): readonly (readonly [string, string])[] =>
  (header ?? '').split(';').flatMap((part): readonly (readonly [string, string])[] => {
    const separator = part.indexOf('=');
    if (separator < 1) {
      return [];
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    return COOKIE_NAME.test(name) && isCookieValue(value) ? [[name, value]] : [];
  });

/**
 * One cookie of a request, exactly as sent: the value is not percent-decoded, so an escape that would decode to a
 * control character is a value that is no cookie, and a name that appears twice (a sibling host can plant a second
 * one that comes first) is `DUPLICATE`, never the first or the last.
 */
export const readCookie = (header: string | null, name: string): CookieRead => {
  const values = pairsOf(header).filter(([stated]) => stated === name);
  const [first] = values;
  if (first === undefined) {
    return { outcome: 'ABSENT' };
  }
  return values.length > 1 ? { outcome: 'DUPLICATE' } : { outcome: 'PRESENT', value: Redacted.make(first[1]) };
};

/** The cookies of a request that were sent once and are plain, as the browser sent them, each held redacted. */
export const readCookies = (header: string | null): ReadonlyMap<string, Redacted.Redacted> => {
  const counted = Map.groupBy(pairsOf(header), ([name]) => name);
  const once = new Map<string, Redacted.Redacted>();
  for (const [name, sent] of counted) {
    const [only] = sent;
    if (sent.length === 1 && only !== undefined) {
      once.set(name, Redacted.make(only[1]));
    }
  }
  return once;
};

/**
 * A response with one more cookie, serialized where every cookie is; none (the response is not answered) where the cookie
 * cannot be written.
 */
export const withCookie = (
  response: Response,
  name: string,
  value: string,
  options: Omit<typeof cookieAttributes, 'httpOnly'> & {
    readonly httpOnly: boolean;
    readonly maxAge?: Duration.Duration;
  },
): Effect.Effect<Option.Option<Response>> =>
  HttpServerResponse.setCookie(HttpServerResponse.fromWeb(response), name, value, options).pipe(
    Effect.map((written) => written.pipe(HttpServerResponse.toWeb, Option.some)),
    Effect.orElseSucceed(() => Option.none<Response>()),
  );
