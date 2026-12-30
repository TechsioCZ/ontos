import { localizeHref as prefixHref, splitLocale } from "@/ontos/market-locale";
import { internalPath, localizePath } from "./route-paths";

/** The page (its Czech route path) a public path addresses, without its locale: `/en/cart/summary` → `/kosik/shrnuti`. */
export const stripLocale = (pathname: string): string => {
  const { locale, rest } = splitLocale(pathname);
  return internalPath(rest, locale);
};

/**
 * The public href of an internal page href in a market: the locale prefix and the page words of its language
 * (`/en/cart`, `/en/product/x?variant=y`). Hrefs that need no prefix are returned unchanged.
 */
export const localizeHref = (href: string, locale: string | undefined): string => {
  const prefixed = prefixHref(href, locale);
  return prefixed === href || locale === undefined
    ? prefixed
    : `/${locale}${localizePath(prefixed.slice(locale.length + 1), locale)}`;
};

/**
 * The same page (internal Czech route path, from `stripLocale`) with the same query (search text, filters, sort,
 * pagination) in another market, in that market's own words. Query parameter names are not translated.
 */
export const sameRouteIn = (storePath: string, query: string, locale: string): string => {
  const search = new URLSearchParams(query).toString();
  return localizeHref(search === "" ? storePath : `${storePath}?${search}`, locale);
};
