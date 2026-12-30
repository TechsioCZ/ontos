import type { LocaleSlugs } from "@/ontos/catalog-types";
import type { LocalizedHrefs } from "@/ontos/localized-pages";
import { localizeHref } from "./market-locale";

/**
 * A product or category lives at the slug of the request language (`/en/product/<english-slug>`). A record without a
 * name in that language keeps its Czech slug there. `languages` is the same page in every live market (hreflang).
 */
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
