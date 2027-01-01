import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import type { FavoriteCatalogProduct } from "@/features/favorites/catalog";
import { createCatalog } from "@/ontos/catalog-model";
import { readProducts } from "@/ontos/catalog-server";
import type { CatalogProductVariant } from "@/ontos/catalog-types";
import { withCustomerPrices } from "@/ontos/customer-prices";
import { problem, RequestError, requestDictionary } from "@/ontos/http";
import { ingressTimer } from "@/ontos/request-trace";
import { isBusinessSession } from "@/ontos/session-company";
import { storefrontRuntime } from "@/ontos/runtime";

const noStore = { "cache-control": "no-store" };

/**
 * One product's live OntOS card and variants in the request market (the variant chooser of favorites, watches,
 * questions and sharing, and the favorites list). Read-only public catalog data; for a company's buyer also its warehouses; no mutations.
 */
export const GET = async (
  request: Request,
  {
    params,
    price = withCustomerPrices,
    read = readProducts,
  }: {
    params: Promise<{ slug: string }>;
    price?: typeof withCustomerPrices;
    read?: typeof readProducts;
  },
) => {
  const timer = ingressTimer("product-variants", request.signal);
  const t = requestDictionary(request);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    const { slug } = await params;
    if (!slug || slug.length > 200) {
      throw new RequestError(400, t.server.productVariants.invalid);
    }
    timer.enter("read");
    const page = await read({ pageSize: 1, slug }, "full", false, {
      business: await isBusinessSession(),
      operation: lifetime,
      shared: true,
      warehouses: true,
    });
    timer.enter("price");
    // These rows are bought from directly. A failed price read is an outage with a retry, never a public
    // price offered to a signed-in customer; a guest or a refused session still gets the public prices.
    const priced = await price(page, lifetime, true);
    timer.enter("projection");
    const catalog = createCatalog(priced, { categories: [] });
    const product = catalog.getProductBySlug(slug);
    if (!product) {
      throw new RequestError(404, t.server.productVariants.notFound);
    }
    // A product without variants is itself the one concrete item (same OntOS values, nothing invented).
    const standalone: CatalogProductVariant = {
      availabilityUnknown: product.availabilityUnknown,
      belowPackage: product.belowPackage,
      id: product.id,
      isAction: product.isAction,
      isNew: product.isNew,
      isRecommended: product.isRecommended,
      isSale: product.isSale,
      label: product.name,
      minimumQuantity: product.minimumQuantity,
      originalPriceMinor: product.originalPriceMinor,
      packageQuantity: product.packageQuantity,
      parameters: product.detail.parameters,
      priceMinor: product.priceMinor,
      priceTiers: product.detail.priceTiers,
      priceUnavailableReason: product.priceUnavailableReason,
      quantityStep: product.quantityStep,
      sku: product.sku,
      sourceId: product.id,
      sourceNetWeight: product.netWeight,
      stockCount: product.stockCount,
      unit: product.unit,
      vatRate: product.vatRate,
    };
    const body: FavoriteCatalogProduct = {
      product: catalog.toProductSummary(product),
      variants: product.detail.variants.length ? product.detail.variants : [standalone],
      ...(priced.sessionRefused === true && { sessionRefused: true }),
    };
    timer.enter("encoding");
    return timer.answered(Response.json(body, { headers: noStore }));
  } catch (error) {
    return timer.stopped(problem(error, t.server.outage.catalog));
  } finally {
    lifetime.dispose();
  }
};
