import type { CartLine } from "@/features/cart/cart-state";
import { createCatalog } from "./catalog-model";
import type { ProductPage } from "./catalog-projection";
import type { CatalogProduct } from "./catalog-types";
import type { CustomerOrder } from "./order-model";
import { purchaseConstraints } from "./purchase-constraints";

/** Why one saved order line cannot go back into the cart; the browser words it from its dictionary. */
export type ReorderSkipReason =
  | "not-offered"
  | "price-unavailable"
  | "availability-unknown"
  | "configure-cut";

/** Saved order lines resolved against the current OntOS catalogue of the active market. */
export interface ReorderResolution {
  /** Current product/variant snapshots with the ordered quantities (current prices, never the saved ones). */
  items: CartLine[];
  skipped: { reason: ReorderSkipReason; sku: string }[];
}

const reorderSkipReason = (
  item: Pick<CatalogProduct, "availabilityUnknown" | "priceMinor" | "priceUnavailableReason">,
): ReorderSkipReason | undefined => {
  if (
    (item.priceUnavailableReason !== undefined && item.priceUnavailableReason !== "") ||
    item.priceMinor <= 0
  ) {
    return "price-unavailable";
  }
  if (item.availabilityUnknown === true) {
    return "availability-unknown";
  }
  return undefined;
};

/** The identity and quantity of one line to put back into a cart (a saved order line or an imported row). */
export type CartLineRequest = Pick<
  CustomerOrder["lines"][number],
  "cut" | "productId" | "quantity" | "sku" | "variantId"
>;

/**
 * One requested line as a current cart snapshot of the product's fresh full record (prices, stock, unit and quantity
 * rules from OntOS now), or why it cannot go into the cart.
 */
export const resolveCartLine = (
  line: CartLineRequest,
  product: CatalogProduct | undefined,
): CartLine | ReorderResolution["skipped"][number] => {
  if (line.cut !== undefined) {
    return { reason: "configure-cut", sku: line.sku };
  }
  const hasVariant = line.variantId !== undefined && line.variantId !== "";
  const variant = hasVariant
    ? product?.detail.variants.find((entry) => entry.id === line.variantId)
    : undefined;
  // The read carries only the requested variants, so a variant group is recognised by its summary.
  if (
    product === undefined ||
    (hasVariant ? variant === undefined : product.variantSummary.count > 0)
  ) {
    return { reason: "not-offered", sku: line.sku };
  }
  const item = variant ?? product;
  const reason = reorderSkipReason(item);
  if (reason !== undefined) {
    return { reason, sku: item.sku };
  }
  const [tier] = (variant?.priceTiers ?? product.detail.priceTiers)
    .filter((entry) => entry.minimumQuantity <= line.quantity)
    .toSorted((left, right) => right.minimumQuantity - left.minimumQuantity);
  const unitWeightKg = variant === undefined ? product.netWeight : variant.sourceNetWeight;
  const resolved: CartLine = {
    imageAlt: product.imageAlt,
    imageSrc: variant?.imageSrc ?? product.imageSrc,
    name: product.name,
    priceMinor: tier?.priceMinor ?? item.priceMinor,
    productId: product.id,
    quantity: line.quantity,
    sku: item.sku,
    slug: product.slug,
    stockCount: item.stockCount,
    unit: item.unit,
    vatRate: product.vatRate,
    ...purchaseConstraints(item.minimumQuantity, item.packageQuantity, item.orderQuantityMode),
  };
  if (unitWeightKg !== undefined) {
    resolved.unitWeightKg = unitWeightKg;
  }
  if (variant !== undefined) {
    resolved.variantId = variant.id;
    resolved.variantLabel = variant.label;
  }
  if (tier !== undefined) {
    resolved.priceExcludingVatMinor = tier.priceExcludingVatMinor;
  }
  return resolved;
};

/**
 * Resolves the exact ordered variants against a fresh catalogue read. Prices, stock, units and quantity rules
 * come from OntOS now; the order contributes only identities and quantities. The cart quote re-checks them.
 */
export const resolveReorder = (
  order: Pick<CustomerOrder, "lines">,
  snapshot: ProductPage,
): ReorderResolution => {
  const model = createCatalog(snapshot, { categories: [] });
  const items: CartLine[] = [];
  const skipped: ReorderResolution["skipped"] = [];
  for (const line of order.lines) {
    const resolved = resolveCartLine(line, model.getProductById(line.productId));
    if ("reason" in resolved) {
      skipped.push(resolved);
    } else {
      items.push(resolved);
    }
  }
  return { items, skipped };
};
