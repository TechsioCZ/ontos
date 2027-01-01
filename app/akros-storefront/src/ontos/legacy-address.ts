import "server-only";
import { getBrandId } from "@/brand/market-policy";
import redirects from "@/catalog-import/generated/legacy-redirects.generated.json";

/** The old address is gone for good: nothing in the shop replaces it. */
const GONE = "";

/**
 * Old slug → the new address without its market prefix. Each generated line is a target and the old slugs it replaces;
 * an old variant slug is written `<item id>:<slug>`.
 */
const readAddresses = (): ReadonlyMap<string, string> => {
  const addresses = new Map<string, string>();
  const add = (lines: readonly string[], addressOf: (target: string) => string) => {
    for (const line of lines) {
      const [target = "", ...slugs] = line.split(" ");
      for (const entry of slugs) {
        const colon = entry.indexOf(":");
        const variant =
          colon === -1 ? "" : `?variantDetail=item-${entry.slice(0, colon)}#product-variants`;
        addresses.set(entry.slice(colon + 1), `${addressOf(target)}${variant}`);
      }
    }
  };
  add(redirects.products, (slug) => `/produkt/${slug}`);
  add(redirects.categories, (slug) => `/kategorie/${slug}`);
  add(redirects.pages, (path) => path);
  for (const slug of redirects.gone) {
    addresses.set(slug, GONE);
  }
  return addresses;
};

let known: ReadonlyMap<string, string> | undefined;

export type LegacyAddress = { kind: "gone" } | { href: string; kind: "moved" };

/**
 * Where an address of the old akros.cz shop (`/<slug>`) lives now, with the request's query kept: an internal Czech
 * href without the market prefix. Undefined when the old shop had no such address. The map is read once, on first use.
 */
export const legacyAddress = (pathname: string, search: string): LegacyAddress | undefined => {
  if (getBrandId() !== "akros") {
    return undefined;
  }
  known ??= readAddresses();
  const address = known.get(pathname.replaceAll(/^\/|\/$/gu, ""));
  if (address === undefined) {
    return undefined;
  }
  if (address === GONE) {
    return { kind: "gone" };
  }
  const [, path = "", query = "", hash = ""] =
    /^(?<path>[^?#]*)(?<query>\?[^#]*)?(?<hash>#.*)?$/u.exec(address) ?? [];
  const kept = query === "" ? search : `${query}${search.replace(/^\?/u, "&")}`;
  return { href: `${path}${kept}${hash}`, kind: "moved" };
};
