import { Schema } from "effect";
import { CatalogProductSummarySchema, CatalogProductVariantSchema } from "@/ontos/catalog-types";
import type { CatalogProductSummary, CatalogProductVariant } from "@/ontos/catalog-types";
import { marketRequestHeaders } from "@/ontos/market-locale";

/** One product's live OntOS card and variants (`GET /api/ontos/product-variants/<slug>`). */
export interface FavoriteCatalogProduct {
  product: CatalogProductSummary;
  /** The portal refused the session this was asked with: these are a guest's prices. */
  sessionRefused?: boolean;
  variants: CatalogProductVariant[];
}

const isFavoriteCatalogProduct = Schema.is(
  Schema.Struct({
    product: CatalogProductSummarySchema,
    sessionRefused: Schema.optionalKey(Schema.Boolean),
    variants: Schema.mutable(Schema.Array(CatalogProductVariantSchema)),
  }),
);

export const loadFavoriteProduct = async (
  slug: string,
  signal?: AbortSignal,
  /** Ask as a guest, without this browser's session. */
  asGuest = false,
): Promise<FavoriteCatalogProduct> => {
  const response = await fetch(`/api/ontos/product-variants/${encodeURIComponent(slug)}`, {
    credentials: asGuest ? "omit" : "same-origin",
    headers: marketRequestHeaders(),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Product variants could not be loaded (${response.status}).`);
  }
  const body: unknown = await response.json();
  // Validate without decoding: callers retain the original card, variants and owner metadata.
  if (!isFavoriteCatalogProduct(body)) {
    throw new Error("Product variants response is invalid.");
  }
  return body;
};
