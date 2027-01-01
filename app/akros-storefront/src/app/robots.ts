import type { MetadataRoute } from "next";
import { indexedOrigin, PRIVATE_PAGES } from "@/ontos/indexing";
import { localizeHref } from "@/ontos/market-href";
import { DEFAULT_MARKET_LOCALE } from "@/ontos/market-locale";

/** Read at request time: one build serves the nonproduction stage and the indexed shop. */
export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  const origin = indexedOrigin();
  if (origin === undefined) {
    return { rules: { disallow: "/", userAgent: "*" } };
  }
  return {
    rules: {
      allow: "/",
      disallow: PRIVATE_PAGES.map((path) => localizeHref(path, DEFAULT_MARKET_LOCALE)),
      userAgent: "*",
    },
    sitemap: `${origin}/sitemap.xml`,
  };
}
