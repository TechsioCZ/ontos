/**
 * Every shop page lives under its market's locale (`/cs/...`). Shared by the proxy, server and browser: no credentials,
 * no OntOS reads. The market itself always comes from `commerce.market-catalog` (src/ontos/market.ts). Pages have Czech
 * addresses here; ŠroubShop's Slovak and English page words are in `src/sroubshop` and reach the server through
 * `market-href.ts` and its own browser code through `SroubshopMarketProvider`.
 */

import { Schema } from "effect";
import { staffSessionHeaders } from "@/lib/staff-session";

/** Request header carrying the path locale: set by the proxy for pages, sent by the browser to API routes. */
export const MARKET_LOCALE_HEADER = "x-akros-market-locale";
/** Proxy → render: the storefront path without the locale prefix (canonical). */
export const STORE_PATH_HEADER = "x-akros-store-path";
/** Proxy → render: the query of that page (`?order=…`, or empty). */
export const STORE_SEARCH_HEADER = "x-akros-store-search";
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
export const stripLocale = (pathname: string): string => splitLocale(pathname).rest;

/**
 * The public href of an internal page href (`/kosik`, `/produkt/x?variant=y`, `/`): with the locale prefix. External,
 * protocol-relative, hash-only and already prefixed hrefs are returned unchanged.
 */
export const localizeHref = (href: string, locale: string | undefined): string => {
  if (locale === undefined || locale === "" || !href.startsWith("/") || href.startsWith("//")) {
    return href;
  }
  if (/^\/(?<segment>[^/?#]*)/u.exec(href)?.groups?.segment === locale) {
    return href;
  }
  // `/`, `/?q=…` and `/#…` address the market's homepage.
  return /^\/(?:[?#]|$)/u.test(href) ? `/${locale}${href.slice(1)}` : `/${locale}${href}`;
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
 * The shop's payment page (`/cs/platba/mock?token=…`; ŠroubShop's English one is `/en/payment/…`), or AKROS's
 * confirmation that starts the Comgate payment (`/cs/potvrzeni-objednavky?order=…&payment=comgate`): the only places a
 * placed order may send the browser. Anything else (another site, another page, mixed-language words) is not.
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
    (rest.startsWith(locale === "en" ? "/payment/" : "/platba/") ||
      (locale === "cs" && rest === "/potvrzeni-objednavky"))
  );
};

/** Price-bearing catalog routes (internal Czech page paths). */
export const isCatalogPath = (path: string): boolean =>
  /^\/(?:$|kategorie\/|produkt\/|vyhledavani$|novinky-a-akce$)/u.test(path);

/**
 * Browser only: the headers of `/api/ontos/*` calls: the market of the current location's path, and the staff session
 * the page shows.
 */
export const marketRequestHeaders = (): Record<string, string> => {
  const pathname = globalThis.window?.location.pathname;
  if (pathname === undefined) {
    return {};
  }
  const { locale } = splitLocale(pathname);
  return locale === undefined
    ? staffSessionHeaders()
    : { [MARKET_LOCALE_HEADER]: locale, ...staffSessionHeaders() };
};
