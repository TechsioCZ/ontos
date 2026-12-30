import "server-only";
import type { Metadata } from "next";
import { getMarketResolution } from "@/ontos/active-market";
import { isCatalogPath } from "@/ontos/market-locale";
import { dictionaryFor } from "./dictionaries";
import { localizeHref } from "./market-locale";

/** The gate page's title, or the page's canonical URL and its alternates in the other live markets. */
export const marketMetadata = async (path: string): Promise<Metadata> => {
  const resolution = await getMarketResolution();
  if (resolution.kind !== "live") {
    const { market } = dictionaryFor(resolution.locale);
    return { title: resolution.kind === "unknown" ? market.unknownTitle : market.unavailableTitle };
  }
  // The same page in each market's own page words (`path` is the internal Czech route path).
  const href = (locale: string) => localizeHref(path, locale);
  const alternates: NonNullable<Metadata["alternates"]> = {
    canonical: href(resolution.market.locale),
  };
  if (isCatalogPath(path)) {
    alternates.languages = Object.fromEntries(
      resolution.live.map((market) => [market.locale, href(market.locale)]),
    );
  }
  return { alternates };
};
