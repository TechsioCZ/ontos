import "server-only";
import { AKROS_ORIGIN, getBrandId } from "@/brand/market-policy";
import { hostname } from "./hostname";

/** One shopper's pages (internal Czech paths, each with everything below it): never in a search engine. */
export const PRIVATE_PAGES = [
  "/detail-objednavky",
  "/dokonceni-registrace",
  "/historie-objednavek",
  "/kosik",
  "/muj-ucet",
  "/oblibene",
  "/obnova-hesla",
  "/overeni-emailu",
  "/platba",
  "/pokladna",
  "/potvrzeni-objednavky",
  "/pozvanka",
  "/prihlaseni",
  "/registrace",
  "/sledovani-zasilky",
  "/vyhledavani",
  "/zapomenute-heslo",
] as const;

const NEVER_INDEXED = [...PRIVATE_PAGES, "/api", "/commerce-customer-context-api"];

/** A site's host name; the apex and its `www.` form are one site. */
const siteOf = (host: string) => hostname(host).replace(/^www\./u, "");

/**
 * The public origin search engines index this shop at. None, and the whole shop stays out of them, unless the server
 * runs with `STOREFRONT_INDEXING_ENABLED=true` and the request's Host is the public one: a stage or preview host stays
 * closed even with the setting. ŠroubShop has no configured public origin, so it is never indexed.
 */
export const indexedOrigin = (host: string | null): string | undefined =>
  process.env.STOREFRONT_INDEXING_ENABLED === "true" &&
  getBrandId() === "akros" &&
  siteOf(host ?? "") === siteOf(new URL(AKROS_ORIGIN).host)
    ? AKROS_ORIGIN
    : undefined;

/** Whether search engines may index an internal path (without its locale) at the request's Host. */
export const isIndexable = (path: string, host: string | null): boolean =>
  indexedOrigin(host) !== undefined &&
  !NEVER_INDEXED.some((hidden) => path === hidden || path.startsWith(`${hidden}/`));
