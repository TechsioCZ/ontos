/*
 * Where a visitor returns to after signing in (E29 #1998). Only a path of this storefront is ever followed: the value
 * comes from the address bar, so it is a request for a redirect that anybody can forge, and anything that is not
 * plainly a path of this origin is the homepage instead (no open redirect).
 */

/** Where the sign-in page is. A deployment reserves it (`reservedPaths`), so no address authority decides it. */
export const SIGN_IN_ADDRESS = '/sign-in';

const LONGEST = 2048;
const BASE = 'https://this-origin.invalid';
// A control character is also what a browser strips from an address (`/\t/host` is `//host`), so none may pass.
const CONTROL_CHARACTER = /\p{Cc}/u;
const OWN_ROUTES = [SIGN_IN_ADDRESS, '/_bff'];

const isOwnRoute = (pathname: string): boolean =>
  OWN_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`));

/** The path and query of `raw` when it is a path of this origin that is worth returning to; `fallback` otherwise. */
export const safeReturnPath = (raw: string | null | undefined, fallback = '/'): string => {
  if (
    raw === null ||
    raw === undefined ||
    raw.length > LONGEST ||
    !raw.startsWith('/') ||
    raw.startsWith('//') ||
    raw.includes('\\') ||
    CONTROL_CHARACTER.test(raw)
  ) {
    return fallback;
  }
  const parsed = URL.canParse(raw, BASE) ? new URL(raw, BASE) : undefined;
  if (parsed === undefined || parsed.origin !== BASE || isOwnRoute(parsed.pathname)) {
    return fallback;
  }
  return `${parsed.pathname}${parsed.search}`;
};

/** The sign-in page that returns to `returnTo` (checked as above), and says why it was asked for when it is known. */
export const signInAddress = (returnTo: string, reason?: 'expired'): string => {
  const query = new URLSearchParams({ return: safeReturnPath(returnTo) });
  if (reason !== undefined) {
    query.set('reason', reason);
  }
  return `${SIGN_IN_ADDRESS}?${query.toString()}`;
};
