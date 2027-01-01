import "server-only";
import { AKROS_ORIGIN, getBrandId } from "@/brand/market-policy";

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

/**
 * The public origin search engines index this shop at. None, and the whole shop stays out of them, unless the server
 * runs with `STOREFRONT_INDEXING_ENABLED=true`. ŠroubShop has no configured public origin, so it is never indexed.
 */
export const indexedOrigin = (): string | undefined =>
  process.env.STOREFRONT_INDEXING_ENABLED === "true" && getBrandId() === "akros"
    ? AKROS_ORIGIN
    : undefined;

/** Whether search engines may index an internal path (without its locale). */
export const isIndexable = (path: string): boolean =>
  indexedOrigin() !== undefined &&
  !NEVER_INDEXED.some((hidden) => path === hidden || path.startsWith(`${hidden}/`));
