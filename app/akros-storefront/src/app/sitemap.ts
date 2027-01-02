import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { readSitemap } from "@/feeds/sitemap";
import { indexedOrigin } from "@/ontos/indexing";

/** Read at request time: the market and its catalogue come from OntOS, never from the build. */
export const dynamic = "force-dynamic";

/**
 * `/sitemap.xml`: the homepage, information pages, blog, categories and products (ŠroubShop: of every live market,
 * with hreflang alternates). robots.ts keeps the nonproduction stage out of search engines; the sitemap is there for
 * feed and search console checks.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [requestHeaders, pages] = await Promise.all([headers(), readSitemap()]);
  const [forwarded] = requestHeaders.get("x-forwarded-proto")?.split(",") ?? [];
  const protocol = forwarded?.trim() || "http";
  const host = requestHeaders.get("host");
  if (host === null) {
    throw new Error("A sitemap request without a Host header");
  }
  const origin = indexedOrigin(host) ?? `${protocol}://${host}`;
  return pages.map(({ alternates, path }) => ({
    ...(alternates !== undefined && {
      alternates: {
        languages: Object.fromEntries(
          Object.entries(alternates).map(([locale, alternate]) => [
            locale,
            `${origin}${alternate}`,
          ]),
        ),
      },
    }),
    url: `${origin}${path}`,
  }));
}
