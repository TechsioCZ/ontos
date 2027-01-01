import { channelFor, inChannel } from "@/ontos/channel";
import { b2bGate } from "@/ontos/b2b";
import { isOldCompanyHost, onCanonicalHost } from "@/ontos/canonical-host";
import { NextRequest, NextResponse } from "next/server";
import {
  resolveThemeChoice,
  themePreviewEnabled,
  THEME_COOKIE,
  THEME_HEADER,
} from "@/theme-preview/config";
import { hasCredentialQuery } from "@/ontos/credential-url";
import { requestOrigin } from "@/ontos/http";
import { isIndexable } from "@/ontos/indexing";
import { AKROS_ORIGIN, getBrandId, hasSeveralMarkets } from "@/brand/market-policy";
import type { ResolutionOutcome } from "@/ontos/market";
import { storefrontMarketKind } from "@/sroubshop/markets";
import { Option, Schema } from "effect";
import { legacyAddress } from "@/ontos/legacy-address";
import { internalPath, localizeHref } from "@/ontos/market-href";
import { returnAddress, withReturn } from "@/ontos/return-address";
import {
  DEFAULT_MARKET_LOCALE,
  isMarketRedirectPath,
  MARKET_LOCALE_HEADER,
  splitLocale,
  STORE_PATH_HEADER,
  STORE_SEARCH_HEADER,
  UNAVAILABLE_MARKET_PATH,
  UNKNOWN_MARKET_PATH,
} from "@/ontos/market-locale";

/** Unprefixed by design: BFF routes, Next assets, OntOS customer-context callbacks and public files. */
const passThrough = (pathname: string, locale: string | undefined) =>
  /^\/(?:api|_next|obrazky|novinky-z-erp\/obrazky|commerce-customer-context-api|storefront|akros|sroubshop)(?:\/|$)/u.test(
    pathname,
  ) ||
  (locale === undefined && /^\/[^/]*\.[A-Za-z0-9]+$/u.test(pathname));

const publicResponse = (request: NextRequest, locale: string | undefined) => {
  const { pathname } = request.nextUrl;
  // The public image address in AKROS mail must survive the move to this storefront.
  if (pathname === "/data/upload/images/assets/logo-1.png" && getBrandId() === "akros") {
    return NextResponse.rewrite(new URL("/akros/logo-akros.png", request.url));
  }
  return passThrough(pathname, locale) ? NextResponse.next() : undefined;
};

const ITEM_PATH = /^\/(?:produkt|kategorie)\/[^/]+\/?$/u;
const PRIVATE = "private, no-store";
const CACHE_CONTROL = "cache-control";

const ShownSlugSchema = Schema.Struct({ slug: Schema.String });
const parseShownSlug = Schema.decodeUnknownOption(ShownSlugSchema);

/** What the catalog says of a product or category document: not sold here, or the slug its language shows. */
type ItemProbe =
  | { readonly kind: "missing" }
  | { readonly kind: "shown"; readonly slug: string }
  | undefined;

/**
 * A document request for a product or category (soft navigations skip; the page redirects those itself): `missing`
 * when the market does not sell it, else the slug the request language shows. Undefined when not an item or unknown.
 */
const probeItem = async (
  internal: string,
  b2b: boolean,
  headers: Headers,
  signal: AbortSignal,
): Promise<ItemProbe> => {
  // A loopback probe has no customer session and addresses the retail host.
  if (b2b || !ITEM_PATH.test(internal) || internal.startsWith("/kategorie/akroscz-vyroba")) {
    return undefined;
  }
  if (headers.has("next-action") || headers.has("rsc") || headers.has("next-router-prefetch")) {
    return undefined;
  }
  const probe = new URL("/api/ontos/exists", `http://127.0.0.1:${process.env.PORT ?? "3000"}`);
  probe.searchParams.set("path", internal);
  const forwarded = new Headers({
    [MARKET_LOCALE_HEADER]: headers.get(MARKET_LOCALE_HEADER) ?? "",
  });
  for (const name of ["x-forwarded-host", "x-forwarded-proto"]) {
    const value = headers.get(name);
    if (value !== null && value !== "") {
      forwarded.set(name, value);
    }
  }
  try {
    const response = await fetch(probe, {
      cache: "no-store",
      headers: forwarded,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (response.status === 404) {
      return { kind: "missing" };
    }
    if (response.status !== 200) {
      return undefined;
    }
    const shown = Option.getOrUndefined(parseShownSlug(await response.json()));
    return shown === undefined ? undefined : { kind: "shown", slug: shown.slug };
  } catch {
    return undefined;
  }
};

/** The internal item path with the slug its language shows (`/produkt/<cs-slug>` → `/produkt/<en-slug>`). */
const withShownSlug = (internal: string, probe: ItemProbe) =>
  probe?.kind === "shown"
    ? internal.replace(
        /^(?<kind>\/[^/]+\/)[^/]+(?<end>\/?)$/u,
        `$<kind>${encodeURIComponent(probe.slug)}$<end>`,
      )
    : internal;

const rewriteMarket = (target: URL, headers: Headers) =>
  NextResponse.rewrite(target, {
    request: { headers },
    status: target.pathname === UNKNOWN_MARKET_PATH ? 404 : 200,
  });

/** A legacy URL without a locale moves permanently into the Czech market; one no market path can hold is unknown. */
const intoCzechMarket = (request: NextRequest, pathname: string, search: string) => {
  const czech = `/${DEFAULT_MARKET_LOCALE}${pathname === "/" ? "" : pathname}`;
  return isMarketRedirectPath(czech, DEFAULT_MARKET_LOCALE)
    ? NextResponse.redirect(new URL(`${czech}${search}`, requestOrigin(request)), 308)
    : NextResponse.rewrite(new URL(UNKNOWN_MARKET_PATH, request.url), { status: 404 });
};

/** AKROS sold in Slovakia and the EU at these addresses; each page moved to its Czech one. */
const RETIRED_AKROS_LOCALES: ReadonlySet<string> = new Set(["en", "sk"]);

/**
 * An old Slovak or English AKROS address moves permanently, in one redirect, to its Czech page with the same query, or
 * to the homepage when the product or category is no longer sold.
 */
const fromRetiredMarket = async (
  request: NextRequest,
  { locale, rest }: { locale: string; rest: string },
  b2b: boolean,
) => {
  const internal = internalPath(rest, locale);
  const headers = new Headers(request.headers);
  headers.set(MARKET_LOCALE_HEADER, DEFAULT_MARKET_LOCALE);
  const item = await probeItem(internal, b2b, headers, request.signal);
  return item?.kind === "missing"
    ? intoCzechMarket(request, "/", "")
    : intoCzechMarket(request, withShownSlug(internal, item), request.nextUrl.search);
};

/** What a visitor of an old address reads when nothing in the shop replaced it. */
const GONE_PAGE = `<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Stránka už neexistuje | AKROS</title><h1>Stránka už neexistuje</h1><p>Tento obsah jsme z e-shopu odstranili. Pokračujte na <a href="/${DEFAULT_MARKET_LOCALE}">úvodní stránku</a>.</p></html>`;

const gone = () =>
  new NextResponse(GONE_PAGE, {
    headers: { "content-type": "text/html; charset=utf-8" },
    status: 410,
  });

/** An address of the old akros.cz shop moves permanently, in one redirect, to what replaced it; a dropped one is gone. */
const fromOldShop = (request: NextRequest) => {
  const address = legacyAddress(request.nextUrl.pathname, request.nextUrl.search);
  if (address?.kind === "gone") {
    return gone();
  }
  return address === undefined
    ? undefined
    : NextResponse.redirect(
        new URL(`/${DEFAULT_MARKET_LOCALE}${address.href}`, requestOrigin(request)),
        301,
      );
};

/**
 * An address of the old company shop (b2b.akros.cz) moves, in one redirect, to the login form of the one shop, which
 * then opens what replaced the address, or the homepage when nothing is known to. A dropped address is gone here too.
 */
const fromOldCompanyShop = (request: NextRequest) => {
  const { pathname, search } = request.nextUrl;
  const address = legacyAddress(pathname, hasCredentialQuery(request.nextUrl) ? "" : search);
  if (address?.kind === "gone") {
    return gone();
  }
  const login = withReturn("/prihlaseni", returnAddress(address?.href) ?? "/");
  return NextResponse.redirect(`${AKROS_ORIGIN}${localizeHref(login, DEFAULT_MARKET_LOCALE)}`, 301);
};

/** Answers that need no page. The old shop comes first: its address may end like a file name (`/material-1.4404`). */
const withoutPage = (request: NextRequest, locale: string | undefined) =>
  (locale === undefined ? fromOldShop(request) : undefined) ?? publicResponse(request, locale);

/** An address that names no market: an old one of a retired AKROS market, or one from before the shop had `/cs`. */
const withoutMarket = async (request: NextRequest, b2b: boolean) => {
  const { pathname, search } = request.nextUrl;
  const { locale, rest } = splitLocale(pathname);
  return !hasSeveralMarkets() && locale !== undefined && RETIRED_AKROS_LOCALES.has(locale)
    ? await fromRetiredMarket(request, { locale, rest }, b2b)
    : intoCzechMarket(request, pathname, search);
};

/** AKROS has nothing to ask. An owner outage is reported by the render (catalog error page), never as an unknown market. */
const marketKind = async (locale: string, signal: AbortSignal): Promise<ResolutionOutcome> => {
  if (!hasSeveralMarkets()) {
    return "live";
  }
  return await storefrontMarketKind(locale, { signal }).catch(() => "live" as const);
};

/** The market a page address names. AKROS knows only `/cs`: any other first segment is a page name there. */
const addressOf = (pathname: string) => {
  const address = splitLocale(pathname);
  return hasSeveralMarkets() || address.locale === DEFAULT_MARKET_LOCALE
    ? address
    : { rest: pathname };
};

/**
 * Path-based markets. `/{locale}/rest` is rewritten to Kai's existing route `/rest` with the locale in a
 * request header (a browser-sent header of the same name is overwritten). Legacy URLs without a locale
 * redirect permanently (308) into the Czech market, keeping the query.
 */
const route = async (request: NextRequest, b2b: boolean) => {
  const { pathname, search } = request.nextUrl;
  const { locale, rest } = addressOf(pathname);
  if (hasCredentialQuery(request.nextUrl)) {
    // Next's proxy adapter requires an absolute redirect, using the browser's origin rather than its loopback URL.
    const response = NextResponse.redirect(
      new URL(localizeHref("/prihlaseni", locale ?? DEFAULT_MARKET_LOCALE), requestOrigin(request)),
      303,
    );
    response.headers.set(CACHE_CONTROL, "no-store");
    response.headers.set("referrer-policy", "no-referrer");
    return response;
  }
  const asset = withoutPage(request, locale);
  if (asset !== undefined) {
    return asset;
  }
  const themeChoice = resolveThemeChoice(
    themePreviewEnabled(),
    request.nextUrl.searchParams,
    request.cookies.get(THEME_COOKIE)?.value,
  );
  if (themeChoice.kind === "invalid") {
    const response = new NextResponse("Unknown or ambiguous DEV preview theme.", { status: 400 });
    response.headers.set(CACHE_CONTROL, PRIVATE);
    response.cookies.delete(THEME_COOKIE);
    return response;
  }
  if (locale === undefined) {
    return await withoutMarket(request, b2b);
  }
  const kind = await marketKind(locale, request.signal);
  // NextURL normalizes loopback IPs to localhost. Rewrites must keep the receiving
  // server origin, otherwise Next treats them as external and runs the proxy again.
  // The page the path addresses, in its Czech route words (each market's own words, or the Czech ones of old links).
  const internal = internalPath(rest, locale);
  const target = new URL(request.url);
  if (kind === "unknown") {
    target.pathname = UNKNOWN_MARKET_PATH;
  } else {
    target.pathname = kind === "not-active" ? UNAVAILABLE_MARKET_PATH : internal;
  }
  const headers = new Headers(request.headers);
  // Never trust a browser-supplied preview header, including when preview is disabled.
  headers.delete(THEME_HEADER);
  if (themeChoice.kind === "selected") {
    headers.set(THEME_HEADER, themeChoice.theme);
  }
  headers.set(MARKET_LOCALE_HEADER, locale);
  headers.set(STORE_PATH_HEADER, internal);
  headers.set(STORE_SEARCH_HEADER, search);
  // The loading shell streams a 200 before the page can call notFound(): decide existence first for documents.
  const item =
    kind === "live" ? await probeItem(internal, b2b, headers, request.signal) : undefined;
  if (item?.kind === "missing") {
    target.pathname = UNKNOWN_MARKET_PATH;
  }
  // Another language's page words or slug (old Czech links under /en or /sk) move permanently to this language's,
  // words and slug in one redirect, keeping the query.
  const canonical = localizeHref(withShownSlug(internal, item), locale);
  if (kind === "live" && item?.kind !== "missing" && canonical !== pathname) {
    if (!isMarketRedirectPath(canonical, locale)) {
      // Never a redirect off the market's own paths (`/en//evil.com` would name another host): an unknown page.
      target.pathname = UNKNOWN_MARKET_PATH;
      return rewriteMarket(target, headers);
    }
    return NextResponse.redirect(new URL(`${canonical}${search}`, requestOrigin(request)), 308);
  }
  const response = rewriteMarket(target, headers);
  if (themeChoice.kind === "selected") {
    response.headers.set(CACHE_CONTROL, PRIVATE);
    if (themeChoice.remember) {
      response.cookies.set(THEME_COOKIE, themeChoice.theme, {
        httpOnly: true,
        path: "/",
        sameSite: "lax",
        secure: requestOrigin(request).startsWith("https://"),
      });
    }
  }
  return response;
};

/** The request for the same address without its trailing slash, or this request when it has none. */
const withoutTrailingSlash = (request: NextRequest) => {
  const url = new URL(request.url);
  if (url.pathname === "/" || !url.pathname.endsWith("/")) {
    return request;
  }
  url.pathname = url.pathname.slice(0, -1);
  const { headers, method, signal } = request;
  return new NextRequest(url, { headers, method, signal });
};

/** Permanently to the address of this request. Joined as text: a path like `//evil.com` would name another host. */
const toAddressOf = (request: NextRequest) =>
  NextResponse.redirect(
    `${requestOrigin(request)}${request.nextUrl.pathname}${request.nextUrl.search}`,
    308,
  );

/**
 * The retail shop's answer. Next's own trailing-slash redirect is off (next.config.ts) because it runs before this proxy
 * and would add a hop: an address that moves goes straight to its final one, any other page only loses its slash.
 */
const retailResponse = async (request: NextRequest) => {
  const slashless = withoutTrailingSlash(request);
  const response = await route(slashless, false);
  const answered =
    slashless === request ||
    response.headers.has("location") ||
    response.status === 404 ||
    response.status === 410;
  return onCanonicalHost(slashless, answered ? response : toAddressOf(slashless));
};

/** The B2B shop's answer: the slash goes before the gate, as the gate reads the address. */
const companyResponse = async (request: NextRequest) => {
  const slashless = withoutTrailingSlash(request);
  return slashless === request
    ? ((await b2bGate(request)) ?? (await route(request, true)))
    : toAddressOf(slashless);
};

export const proxy = async (request: NextRequest) => {
  if (isOldCompanyHost(request)) {
    return fromOldCompanyShop(request);
  }
  const host = request.headers.get("host") ?? request.nextUrl.host;
  const channel = channelFor(host);
  return await inChannel(channel, async () => {
    if (channel === "B2C") {
      const response = await retailResponse(request);
      if (isIndexable(addressOf(request.nextUrl.pathname).rest, host)) {
        // next.config.ts says noindex on every response, and a proxy can replace that header but not remove it.
        response.headers.set("x-robots-tag", "all");
      }
      return response;
    }
    const response = await companyResponse(request);
    response.headers.set(CACHE_CONTROL, PRIVATE);
    response.headers.set("x-robots-tag", "noindex, nofollow, noarchive");
    return response;
  });
};
