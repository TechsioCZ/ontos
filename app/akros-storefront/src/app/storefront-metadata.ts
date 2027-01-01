import type { Metadata } from "next";
import { headers } from "next/headers";
import { brandLocale, getBrand } from "@/brand";
import { hasSeveralMarkets } from "@/brand/market-policy";
import { getStoreLocale, getStorePath, marketHref } from "@/ontos/active-market";
import { indexedOrigin, isIndexable } from "@/ontos/indexing";
import { marketMetadata } from "@/sroubshop/market-metadata";

export const generateMetadata = async (): Promise<Metadata> => {
  const [locale, path, requestHeaders] = await Promise.all([
    getStoreLocale(),
    getStorePath(),
    headers(),
  ]);
  const host = requestHeaders.get("host");
  const brand = getBrand();
  const base: Metadata = {
    description: brand.metadata.description[brandLocale(locale)],
    icons: { icon: { sizes: "any", type: "image/svg+xml", url: brand.metadata.icon } },
    ...(!isIndexable(path, host) && { robots: { follow: false, index: false, nocache: true } }),
    title: {
      default: brand.metadata.defaultTitle[brandLocale(locale)],
      template: `%s | ${brand.name}`,
    },
  };
  const metadata: Metadata = {
    ...base,
    ...(hasSeveralMarkets()
      ? await marketMetadata(path)
      : { alternates: { canonical: await marketHref(path) } }),
  };
  const publicOrigin = indexedOrigin(host);
  if (publicOrigin !== undefined) {
    metadata.metadataBase = new URL(publicOrigin);
    return metadata;
  }
  const [forwardedProtocol] = requestHeaders.get("x-forwarded-proto")?.split(",") ?? [];
  const protocol = forwardedProtocol?.trim() ?? "";
  if (host !== null && host !== "") {
    metadata.metadataBase = new URL(`${protocol === "" ? "http" : protocol}://${host}`);
  }
  return metadata;
};
