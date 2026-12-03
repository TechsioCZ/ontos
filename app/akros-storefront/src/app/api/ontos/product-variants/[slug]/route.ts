import { Effect } from "effect";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import type { FavoriteCatalogProduct } from "@/features/favorites/catalog";
import { createCatalog } from "@/ontos/catalog-model";
import { readProducts } from "@/ontos/catalog-server";
import type { CatalogProductVariant } from "@/ontos/catalog-types";
import { problem, RequestError, requestDictionary } from "@/ontos/http";

const noStore = { "cache-control": "no-store" };

/**
 * One product's live OntOS card and variants in the request market (the variant chooser of favorites, watches,
 * questions and sharing, and the favorites list). Read-only public catalog data; no account data, no mutations.
 */
export async function GET(
  request: Request,
  {
    params,
    read = readProducts,
  }: {
    params: Promise<{ slug: string }>;
    read?: typeof readProducts;
  },
) {
  const t = requestDictionary(request);
  const lifetime = Effect.runSync(createOperation({ signal: request.signal }));
  try {
    const { slug } = await params;
    if (!slug || slug.length > 200) {
      throw new RequestError(400, t.server.productVariants.invalid);
    }
    const catalog = createCatalog(
      await read({ slug, pageSize: 1 }, "full", false, { operation: lifetime }),
      {
        categories: [],
      },
    );
    const product = catalog.getProductBySlug(slug);
    if (!product) {
      throw new RequestError(404, t.server.productVariants.notFound);
    }
    // A product without variants is itself the one concrete item (same OntOS values, nothing invented).
    const standalone: CatalogProductVariant = {
      vatRate: product.vatRate,
      id: product.id,
      sourceId: product.id,
      sku: product.sku,
      label: product.name,
      sourceNetWeight: product.netWeight,
      minimumQuantity: product.minimumQuantity,
      packageQuantity: product.packageQuantity,
      quantityStep: product.quantityStep,
      priceMinor: product.priceMinor,
      originalPriceMinor: product.originalPriceMinor,
      stockCount: product.stockCount,
      availabilityUnknown: product.availabilityUnknown,
      belowPackage: product.belowPackage,
      priceUnavailableReason: product.priceUnavailableReason,
      unit: product.unit,
      priceTiers: product.detail.priceTiers,
      parameters: product.detail.parameters,
      isAction: product.isAction,
      isRecommended: product.isRecommended,
      isSale: product.isSale,
      isNew: product.isNew,
    };
    const body: FavoriteCatalogProduct = {
      product: catalog.toProductSummary(product),
      variants: product.detail.variants.length ? product.detail.variants : [standalone],
    };
    return Response.json(body, { headers: noStore });
  } catch (error) {
    return problem(error, t.server.outage.catalog);
  } finally {
    lifetime.dispose();
  }
}
