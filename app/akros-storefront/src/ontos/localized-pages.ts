import "server-only";
import { headers } from "next/headers";
import { permanentRedirect } from "next/navigation";
import { getMarketResolution, marketHref } from "./active-market";
import type { LocaleSlugs } from "./catalog-types";
import { localizeHref } from "./market-locale";

/** Canonical and sharing URLs use the same routed Host that selects the storefront channel. */
export const absolutePageUrl = async () => {
  const requestHeaders = await headers();
  const host = requestHeaders.get("host");
  const origin =
    host !== null && host !== ""
      ? `${requestHeaders.get("x-forwarded-proto") ?? "https"}://${host}`
      : undefined;
  return (path: string) => (origin === undefined ? path : new URL(path, origin).toString());
};

/**
 * Product and category pages live at the slug of the request language (`/en/produkt/<english-slug>`). A record that has
 * no name in that language keeps its Czech slug there. Route segments (`produkt`, `kategorie`) are the same in every
 * language.
 */

/** The query string of the page's search params, so a redirect keeps filters, paging and variant selections. */
export const searchOf = (
  search: Readonly<Record<string, string | string[] | undefined>>,
): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) {
        params.append(key, item);
      }
    }
  }
  const query = params.toString();
  return query === "" ? "" : `?${query}`;
};

/**
 * Where a page reached by another language's slug (the Czech slug under `/en`, an old link) moves to: the slug the
 * request language shows, with the same query. None when the page is already at its slug.
 */
export const shownSlugPath = (
  requested: string,
  shown: string,
  path: (slug: string) => string,
  search = "",
): string | undefined => (requested === shown ? undefined : `${path(shown)}${search}`);

/** Permanently (308) moves a page reached by another language's slug to the slug its language shows. */
export const redirectToShownSlug = async (
  requested: string,
  shown: string,
  path: (slug: string) => string,
  search = "",
): Promise<void> => {
  const target = shownSlugPath(requested, shown, path, search);
  if (target !== undefined) {
    permanentRedirect(await marketHref(target));
  }
};

/** A page's URL in the request language and in every live market's language, each at its own slug. */
export interface LocalizedHrefs {
  readonly canonical: string;
  readonly languages: Readonly<Record<string, string>>;
}

export const localizedHrefsFor = (
  path: (slug: string) => string,
  slugs: LocaleSlugs,
  locale: string,
  liveLocales: readonly string[],
): LocalizedHrefs => {
  const href = (language: string) =>
    localizeHref(path(slugs[language] ?? slugs.cs ?? ""), language);
  return {
    canonical: href(locale),
    languages: Object.fromEntries(
      liveLocales.map((language) => [language, href(language)] as const),
    ),
  };
};

/** Canonical URL and hreflang alternates of this request's page; none outside a live market. */
export const localizedAlternates = async (
  path: (slug: string) => string,
  slugs: LocaleSlugs,
): Promise<LocalizedHrefs | undefined> => {
  const resolution = await getMarketResolution();
  return resolution.kind === "live"
    ? localizedHrefsFor(
        path,
        slugs,
        resolution.market.locale,
        resolution.live.map((market) => market.locale),
      )
    : undefined;
};
