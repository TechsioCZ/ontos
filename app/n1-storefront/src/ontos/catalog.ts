import type { Operation, OperationOptions } from "@ontos/storefront-runtime";
import { withOwnerOperation } from "./owner-operation";
import "server-only";
import { cache } from "react";
import { Effect, Match, Schema } from "effect";
import { readConfiguration } from "./config";
import { readStorefront, StorefrontReadUnavailable } from "./gateway";
import { selectMarket } from "./market";
import { readSharedMarketCatalog } from "./market-catalog-read";
import { CatalogResponseSchema, projectCatalog } from "./catalog-model";
import { storefrontRuntime } from "./runtime";
import { createFreshRead } from "./fresh-read";
import { MERCHANDISE_OWNERS } from "./live-changes";
import { createSharedRead } from "./shared-read";

export interface CatalogQuery {
  categorySlug?: string;
  featured?: boolean;
  page?: number;
  productId?: string;
  productIds?: readonly string[];
  q?: string;
  slug?: string;
}

const CatalogQuerySchema = Schema.Struct({
  categorySlug: Schema.optionalKey(Schema.String),
  featured: Schema.optionalKey(Schema.Boolean),
  page: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  productId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  ),
  productIds: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))).check(
      Schema.isMaxLength(24),
    ),
  ),
  q: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  slug: Schema.optionalKey(Schema.String),
});

/** Read-only public channel. No writes, seed catalog or alternate data source lives in this app. */
export const loadCatalog = (locale: string, query: CatalogQuery) =>
  withOwnerOperation(
    Effect.gen(function* loadCatalogProgram() {
      const config = yield* readConfiguration(process.env);
      const { markets, now } = yield* readSharedMarketCatalog(config);
      const market = yield* selectMarket(markets, config, locale, now);
      const { productId, productIds, ...filters } = query;
      const full = query.slug !== undefined || productId !== undefined;
      const fields: "card" | "full" = full ? "full" : "card";
      const catalogQuery = {
        ...filters,
        fields,
        // Only listings carry the category tree; a product page takes its trail from the layout's read.
        includeCategories: !full && productIds === undefined,
        marketId: market.marketRef.resourceId,
        pageSize: full ? 1 : 24,
        storefrontAppId: config.appId,
      };
      const storefrontCatalog: typeof catalogQuery & { productIds?: readonly string[] } = {
        ...catalogQuery,
      };
      if (productIds !== undefined) {
        storefrontCatalog.productIds = productIds;
      } else if (productId !== undefined) {
        storefrontCatalog.productIds = [productId];
      }
      const body = yield* readStorefront(
        config,
        "/currency-aware/merchandise/records",
        {
          view: {
            storefront: true,
            storefrontCatalog,
          },
        },
        CatalogResponseSchema,
      );
      if (body.market.marketId !== market.marketRef.resourceId) {
        return yield* new StorefrontReadUnavailable({ reason: "contract" });
      }
      const hosts = (process.env.STOREFRONT_IMAGE_HOSTS ?? "")
        .split(",")
        .map((host) => host.trim())
        .filter(Boolean);
      return projectCatalog(body, hosts);
    }),
  );

/** Framework edge: retain typed failures until they become an explicit page state. */
const readCatalog = async (locale: string, queryKey: string, options: OperationOptions) =>
  await storefrontRuntime.runPromise(
    Schema.decodeUnknownEffect(Schema.fromJsonString(CatalogQuerySchema))(queryKey).pipe(
      Effect.flatMap((query) => withOwnerOperation(loadCatalog(locale, query), options)),
      Effect.tapError((error) =>
        Effect.logWarning("N1 catalog read unavailable").pipe(
          Effect.annotateLogs(
            Match.value(error).pipe(
              Match.tag("StorefrontReadUnavailable", (failure) => ({
                failure: failure._tag,
                reason: failure.reason,
                status: failure.status ?? 0,
              })),
              Match.orElse(() => ({ failure: error._tag })),
            ),
          ),
        ),
      ),
      Effect.match({
        onFailure: (error) => ({
          reason: Match.value(error).pipe(
            Match.tag("OperationError", (failure) => failure.kind),
            Match.orElse((failure) => failure._tag),
          ),
          state: "unavailable" as const,
        }),
        onSuccess: (catalog) => ({ catalog, state: "ready" as const }),
      }),
    ),
  );

// Public catalogue answers are equal for every shopper of a market: shared across requests, served stale while one
// refresh runs. Merchandise advances the company's catalogue revision with every write (product, category, listing
// policy, stock), so an answer belongs to the revision it was read at. The revision check is one head read the process
// shares, timed as in the AKROS storefront: a visit takes a revision whose read started at most 1.5 s ago, so an admin
// save shows on every visit 1.5 s after it, and while visitors come the head read repeats in the background, so a warm
// visit does not wait for the owner. While the Shell's change stream is open the head is read at each merchandise change
// and every 30 s instead of every 500 ms. It stops 15 s after the last visit, as in AKROS: the warm-up
// (src/instrumentation.ts) counts as a visitor, so a longer time would read around the clock without any shopper.
const CATALOG_TTL_MS = 15_000;
// A visit waits at most OWNER_WAIT_MS for a revision read that is not young, and for the first catalogue read of a new
// revision, then takes the newest answer (up to 10 minutes old), as AKROS does: a slow owner (stage: 0.6-1 s per read)
// never holds a page.
const OWNER_WAIT_MS = 300;
const freshRead = createFreshRead<number>();
const REVISION_TIMING = {
  intervalMs: 500,
  keepAliveMs: 15_000,
  maxAgeMs: 1500,
  owners: MERCHANDISE_OWNERS,
  waitMs: OWNER_WAIT_MS,
};
const RevisionSchema = Schema.Struct({ revision: Schema.Int });
const loadRevision = async (operation: Operation) =>
  await storefrontRuntime.runPromise(
    withOwnerOperation(
      Effect.gen(function* loadCatalogRevision() {
        const config = yield* readConfiguration(process.env);
        const body = yield* readStorefront(
          config,
          "/currency-aware/merchandise/records",
          {
            view: {
              storefront: true,
              storefrontCatalog: { includeCategories: false, mode: "categories" },
            },
          },
          RevisionSchema,
        );
        return body.revision;
      }),
      { operation },
    ),
  );
/**
 * While merchandise is unavailable shoppers keep the revision read last, for up to 10 minutes. `null` once
 * merchandise cannot say: such a read is not shared at all.
 */
const catalogRevision = async (options: OperationOptions) => {
  try {
    return await freshRead("catalog:revision", REVISION_TIMING, loadRevision, options);
  } catch {
    return null;
  }
};

type CatalogResult = Awaited<ReturnType<typeof readCatalog>>;
const sharedRead = createSharedRead<CatalogResult>();
type ReadyCatalog = Extract<CatalogResult, { state: "ready" }>["catalog"];
// Every listing answer of one revision repeats the same category tree (about 1,800 nodes): shared answers keep one copy.
let heldTree: { categories: ReadyCatalog["categories"]; json: string } | undefined;
const shareTree = (result: CatalogResult): CatalogResult => {
  if (result.state !== "ready" || result.catalog.categories.length === 0) {
    return result;
  }
  const json = JSON.stringify(result.catalog.categories);
  if (heldTree?.json !== json) {
    heldTree = { categories: result.catalog.categories, json };
  }
  return {
    ...result,
    catalog: {
      ...result.catalog,
      categories: heldTree.categories,
    },
  };
};

/** One render (or API request) reads each query once; across requests, equal reads share one owner answer. */
export const getCatalog = cache(
  async (locale: string, queryKey: string, options: OperationOptions = {}) => {
    const revision = await catalogRevision(options);
    if (revision === null) {
      return await readCatalog(locale, queryKey, options);
    }
    return await sharedRead(
      `catalog:${locale}:${queryKey}`,
      CATALOG_TTL_MS,
      async (operation) => shareTree(await readCatalog(locale, queryKey, { operation })),
      {
        caller: options,
        generation: revision,
        keep: (result) => result.state === "ready",
        stale: true,
        waitMs: OWNER_WAIT_MS,
      },
    );
  },
);
