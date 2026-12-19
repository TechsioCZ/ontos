/**
 * Path-based storefront markets (`/cs/...`, `/sk/...`, `/en/...`). Shared by the proxy, server and browser:
 * no credentials, no OntOS reads. The locale segment only *selects* a market; the server always resolves it
 * against `commerce.market-catalog` (src/ontos/market.ts) before using it.
 */

import { Schema } from "effect";
import { internalPath, localizePath } from "./route-paths";

/** Request header carrying the path locale: set by the proxy for pages, sent by the browser to API routes. */
export const MARKET_LOCALE_HEADER = "x-akros-market-locale";
/** Proxy → render: the storefront path without the locale prefix (canonical/hreflang). */
export const STORE_PATH_HEADER = "x-akros-store-path";
/**
 * Proxy rewrite targets that read no market data: an unknown locale matches no route (root 404 status),
 * an inactive market renders an empty page (200, noindex) whose content the root layout replaces.
 */
export const UNKNOWN_MARKET_PATH = "/_unknown-market";
export const UNAVAILABLE_MARKET_PATH = "/trh-nedostupny";
/** Legacy URLs without a locale redirect into the Czech market. */
export const DEFAULT_MARKET_LOCALE = "cs";

/** Existing top-level routes whose name would also look like a locale segment. */
const RESERVED_SEGMENTS: ReadonlySet<string> = new Set(["api", "faq"]);

/** A path segment that addresses a market: 2–3 lowercase letters (ISO 639 language), not an existing route. */
export const isLocaleSegment = (segment: string | undefined | null): segment is string =>
  Schema.is(Schema.String)(segment) &&
  /^[a-z]{2,3}$/u.test(segment) &&
  !RESERVED_SEGMENTS.has(segment);

/** `/sk/kategorie/x` → `{ locale: "sk", rest: "/kategorie/x" }`; `/kategorie/x` → `{ rest: "/kategorie/x" }`. */
interface MarketPath {
  locale?: string;
  rest: string;
}

export const splitLocale = (pathname: string): MarketPath => {
  const groups = /^\/(?<segment>[^/]+)(?<rest>\/.*)?$/u.exec(pathname)?.groups;
  if (isLocaleSegment(groups?.segment)) {
    return { locale: groups.segment, rest: groups.rest ?? "/" };
  }
  return { rest: pathname === "" ? "/" : pathname };
};

/** The storefront path without its locale prefix (identical on server and browser, so no hydration mismatch). */
/** The page (its Czech route path) a public path addresses, without its locale: `/en/cart/summary` → `/kosik/shrnuti`. */
export const stripLocale = (pathname: string): string => {
  const { locale, rest } = splitLocale(pathname);
  return internalPath(rest, locale);
};

/**
 * The public href of an internal page href (`/kosik`, `/produkt/x?variant=y`, `/`) in a market: the locale prefix and
 * the page words of its language (`/en/cart`, `/en/product/x?variant=y`). External, protocol-relative, hash-only and
 * already prefixed hrefs are returned unchanged.
 */
export const localizeHref = (href: string, locale: string | undefined): string => {
  if (locale === undefined || locale === "" || !href.startsWith("/") || href.startsWith("//")) {
    return href;
  }
  if (/^\/(?<segment>[^/?#]*)/u.exec(href)?.groups?.segment === locale) {
    return href;
  }
  // `/`, `/?q=…` and `/#…` address the market's homepage.
  return /^\/(?:[?#]|$)/u.test(href)
    ? `/${locale}${href.slice(1)}`
    : `/${locale}${localizePath(href, locale)}`;
};

/**
 * The same page (internal Czech route path, from `stripLocale`) with the same query (search text, filters, sort,
 * pagination) in another market, in that market's own words. Query parameter names are not translated.
 */
export const sameRouteIn = (storePath: string, query: string, locale: string): string => {
  const search = new URLSearchParams(query).toString();
  return localizeHref(search === "" ? storePath : `${storePath}?${search}`, locale);
};

const SAME_SITE_BASE = "https://storefront.invalid";

/** Decoded once, or undefined for malformed escapes: what a browser or an upstream proxy might read the path as. */
const decodedPath = (path: string): string | undefined => {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
};

/**
 * The only target the storefront redirects a page request to: a same-origin absolute path that begins with exactly one
 * `/` and the market `locale` (`/en`, `/en/…`, `/en?…`), with no empty segment (`//`) and no backslash, raw or
 * percent-encoded anywhere in its path. Anything else (`//evil.com`, `/\evil.com`, `/en/%2F%2Fevil.com`) is not a
 * redirect target; the request is answered as an unknown page instead.
 */
export const isMarketRedirectPath = (href: string, locale: string): boolean => {
  // Printable ASCII only (a Location header carries nothing else), starting with one `/` and not a second or a `\`.
  if (!isLocaleSegment(locale) || !/^\/[^/\\][!-~]*$/u.test(href)) {
    return false;
  }
  const url = URL.parse(href, SAME_SITE_BASE);
  const path = href.split(/[?#]/u)[0] ?? "";
  const decoded = decodedPath(path);
  return (
    url !== null &&
    url.origin === SAME_SITE_BASE &&
    decoded !== undefined &&
    !/\/\/|\\/u.test(decoded) &&
    (path === `/${locale}` || path.startsWith(`/${locale}/`)) &&
    url.pathname === path
  );
};

/**
 * A market's payment page in that market's own words (`/en/payment/mock?token=…`, `/cs/platba/mock?token=…`): the only
 * place a placed order may send the browser. Anything else (another site, another page, mixed-language words) is not.
 */
export const isPaymentPagePath = (href: string): boolean => {
  if (!/^\/(?![/\\])\S{1,2048}$/u.test(href)) {
    return false;
  }
  const url = new URL(href, SAME_SITE_BASE);
  const { locale, rest } = splitLocale(url.pathname);
  return (
    url.origin === SAME_SITE_BASE &&
    locale !== undefined &&
    internalPath(rest, locale).startsWith("/platba/") &&
    localizeHref(internalPath(rest, locale), locale) === url.pathname
  );
};

/** Price-bearing catalog routes (internal Czech page paths) (hreflang alternates; the „not configured“ empty state of a market). */
export const isCatalogPath = (path: string): boolean =>
  /^\/(?:$|kategorie\/|produkt\/|vyhledavani$|novinky-a-akce$)/u.test(path);

/** Browser only: the market header for `/api/ontos/*` calls, derived from the current location's path. */
export const marketRequestHeaders = (): Record<string, string> => {
  const pathname = globalThis.window?.location.pathname;
  if (pathname === undefined) {
    return {};
  }
  const { locale } = splitLocale(pathname);
  return locale === undefined ? {} : { [MARKET_LOCALE_HEADER]: locale };
};
