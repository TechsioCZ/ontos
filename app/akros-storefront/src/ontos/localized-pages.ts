import "server-only";
import { headers } from "next/headers";
import { permanentRedirect } from "next/navigation";
import { hasSeveralMarkets } from "@/brand/market-policy";
import { localizedHrefsFor } from "@/sroubshop/localized-hrefs";
import { getMarketResolution, marketHref } from "./active-market";
import { indexedOrigin } from "./indexing";
import type { LocaleSlugs } from "./catalog-types";

/**
 * Canonical and sharing URLs use the same routed Host that selects the storefront channel, or the one public origin
 * of an indexed shop.
 */
export const absolutePageUrl = async () => {
  const requestHeaders = await headers();
  const host = requestHeaders.get("host");
  const requested =
    host !== null && host !== ""
      ? `${requestHeaders.get("x-forwarded-proto") ?? "https"}://${host}`
      : undefined;
  const origin = indexedOrigin(host) ?? requested;
  return (path: string) => (origin === undefined ? path : new URL(path, origin).toString());
};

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
 * Where a page reached by another slug of its record (an old link) moves to: the slug the shop shows, with the same
 * query. None when the page is already at its slug.
 */
export const shownSlugPath = (
  requested: string,
  shown: string,
  path: (slug: string) => string,
  search = "",
): string | undefined => (requested === shown ? undefined : `${path(shown)}${search}`);

/** Permanently (308) moves a page reached by another slug of its record to the slug the shop shows. */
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

/** A page's canonical URL and, in ŠroubShop, the same page in every live market's language (hreflang). */
export interface LocalizedHrefs {
  readonly canonical: string;
  readonly languages: Readonly<Record<string, string>>;
}

/** Canonical URL (and hreflang alternates) of this request's page; none outside a live market. */
export const localizedAlternates = async (
  path: (slug: string) => string,
  slugs: LocaleSlugs,
): Promise<LocalizedHrefs | undefined> => {
  if (!hasSeveralMarkets()) {
    return { canonical: await marketHref(path(slugs.cs ?? "")), languages: {} };
  }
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
