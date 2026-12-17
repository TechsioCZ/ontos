import type { Metadata } from "next";
import { headers } from "next/headers";
import { brandLocale, getBrand } from "@/brand";
import { dictionaryFor } from "@/i18n";
import { getMarketResolution, getStorePath } from "@/ontos/active-market";
import { isCatalogPath, localizeHref } from "@/ontos/market-locale";

export const generateMetadata = async (): Promise<Metadata> => {
  const [resolution, path, requestHeaders] = await Promise.all([
    getMarketResolution(),
    getStorePath(),
    headers(),
  ]);
  const brand = getBrand();
  const locale = resolution.kind === "live" ? resolution.market.locale : resolution.locale;
  const base: Metadata = {
    description: brand.metadata.description[brandLocale(locale)],
    icons: { icon: { sizes: "any", type: "image/svg+xml", url: brand.metadata.icon } },
    robots: { follow: false, index: false, nocache: true },
    title: {
      default: brand.metadata.defaultTitle[brandLocale(locale)],
      template: `%s | ${brand.name}`,
    },
  };
  if (resolution.kind !== "live") {
    const dictionary = dictionaryFor(resolution.locale);
    return {
      ...base,
      title:
        resolution.kind === "unknown"
          ? dictionary.market.unknownTitle
          : dictionary.market.unavailableTitle,
    };
  }
  const [forwardedProtocol] = requestHeaders.get("x-forwarded-proto")?.split(",") ?? [];
  const protocol = forwardedProtocol?.trim() ?? "";
  const host = requestHeaders.get("host");
  // The same page in each market's own page words (`path` is the internal Czech route path).
  const href = (marketLocale: string) => localizeHref(path, marketLocale);
  const alternates: NonNullable<Metadata["alternates"]> = {
    canonical: href(resolution.market.locale),
  };
  // Catalog pages carry hreflang alternates for every live market (same path, other market).
  if (isCatalogPath(path)) {
    alternates.languages = Object.fromEntries(
      resolution.live.map((market) => [market.locale, href(market.locale)]),
    );
  }
  const metadata: Metadata = { ...base, alternates };
  if (host !== null && host !== "") {
    metadata.metadataBase = new URL(`${protocol === "" ? "http" : protocol}://${host}`);
  }
  return metadata;
};
