import "server-only";
import { getBrandId } from "@/brand/market-policy";
import type { OperationOptions } from "@ontos/storefront-runtime";
import {
  getMaximumOrderQuantity,
  normalizeOrderQuantity,
  typedOrderQuantity,
} from "@/features/cart/cart-state";
import type { CartLine } from "@/features/cart/cart-state";
import { createCatalog } from "./catalog-model";
import { readCartProducts, readProducts } from "./catalog-server";
import type { CatalogProduct, CatalogSearchMatch } from "./catalog-types";
import { resolveCartLine } from "./reorder";
import type { ReorderSkipReason } from "./reorder";
import { readSearchVariantMatches } from "./search-variants";

/**
 * How one imported code went: `ok` as requested, `adjusted` to the allowed minimum/multiple/stock, or why it
 * cannot go into the cart.
 */
export type CartImportStatus =
  | "ok"
  | "adjusted"
  | "invalid"
  | "unknown"
  | "out-of-stock"
  | "price-unavailable"
  | "availability-unknown";

/** Why the allowed quantity differs from the requested one. */
export type CartImportReason = "minimum" | "multiple" | "stock";

export interface CartImportRow {
  code: string;
  /** The minimum, order multiple or stock limit that decided the adjusted quantity. */
  limit?: number;
  /** Present for a code that names an orderable product or variant. */
  name?: string;
  /** The quantity that goes into the cart (0 when nothing does). */
  quantity: number;
  /** Which rule adjusted the quantity; absent when the requested quantity is allowed as is. */
  reason?: CartImportReason;
  requested: number;
  /** File lines that carried the code (repeated codes are added up). */
  rows: number[];
  status: CartImportStatus;
  unit?: string;
}

export interface CartImportResolution {
  /** Current snapshots of the `ok`/`adjusted` rows with their corrected quantities. */
  items: CartLine[];
  rows: CartImportRow[];
}

/** Codes looked up at once; a 200-row file never opens 200 catalogue searches side by side. */
const LOOKUP_CONCURRENCY = 6;

const sameCode = (left: string, right: string) =>
  left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;

/** The orderable item whose SKU is exactly `code`: a variant the search attributed, or a product without variants. */
/** A product hit names one variant only when the product has exactly one. */
const onlyVariantOf = (match: CatalogSearchMatch | undefined) =>
  match?.kind === "product" || match?.kind === "unattributed" ? match.onlyVariant : undefined;

const identityOf = async (
  code: string,
  options: OperationOptions,
): Promise<{ productId: string; variantId?: string } | undefined> => {
  const page = await readProducts({ page: 1, pageSize: 6, q: code }, "card", false, options);
  const matches = await readSearchVariantMatches(page.products, code);
  for (const product of page.products) {
    const match = matches.get(product.id);
    const variant = match?.kind === "single" ? match.variant : onlyVariantOf(match);
    if (variant !== undefined && sameCode(variant.sku, code)) {
      return { productId: product.id, variantId: variant.id };
    }
    if (product.variantSummary.count === 0 && sameCode(product.sku, code)) {
      return { productId: product.id };
    }
  }
  return undefined;
};

const lookUp = async (codes: readonly string[], options: OperationOptions) => {
  const found = new Map<string, { productId: string; variantId?: string }>();
  let next = 0;
  // Each worker takes the next code when its previous lookup is answered.
  const worker = async (): Promise<void> => {
    if (next >= codes.length) {
      return;
    }
    const code = codes[next];
    next += 1;
    const identity = await identityOf(code, options);
    if (identity !== undefined) {
      found.set(code, identity);
    }
    await worker();
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, codes.length) }, worker));
  return found;
};

const skipStatus = {
  "availability-unknown": "availability-unknown",
  // An imported row never carries a cut; a code of a cut profile is not a plain orderable item.
  "configure-cut": "unknown",
  "not-offered": "unknown",
  "price-unavailable": "price-unavailable",
} as const satisfies Record<ReorderSkipReason, CartImportStatus>;

const labelOf = (line: CartLine) =>
  line.variantLabel === undefined || line.variantLabel === ""
    ? line.name
    : `${line.name} – ${line.variantLabel}`;

/** The rule that changed the requested quantity, with the limit that decided it. */
const adjustmentOf = (line: CartLine, requested: number, quantity: number, backorders: boolean) => {
  if (quantity === requested) {
    return {};
  }
  if (requested < line.minimumQuantity) {
    return { limit: line.minimumQuantity, reason: "minimum" as const };
  }
  const maximum = getMaximumOrderQuantity(line);
  if (!backorders && requested > maximum) {
    return { limit: maximum, reason: "stock" as const };
  }
  return { limit: line.quantityStep ?? line.minimumQuantity, reason: "multiple" as const };
};

/**
 * Resolves an imported order list (code = storefront SKU, quantity in sales units) against the current catalogue of
 * the active market: exact SKU matches only, quantities corrected to the item's minimum, multiple and stock with the
 * cart's own rule. Nothing is stored; the browser adds the items and the cart quote re-checks them in OntOS.
 */
export const resolveCartImport = async (
  input: readonly { code: string; quantity: number; row: number }[],
  options: OperationOptions,
): Promise<CartImportResolution> => {
  const backorders = getBrandId() === "akros";
  const grouped = new Map<
    string,
    { code: string; fractional: boolean; requested: number; rows: number[] }
  >();
  for (const entry of input) {
    const key = entry.code.trim().toUpperCase();
    const group = grouped.get(key) ?? {
      code: entry.code.trim(),
      fractional: false,
      requested: 0,
      rows: [],
    };
    group.fractional ||= !Number.isInteger(entry.quantity);
    group.requested = Math.round((group.requested + entry.quantity) * 1_000_000) / 1_000_000;
    group.rows.push(entry.row);
    grouped.set(key, group);
  }
  const groups = [...grouped.values()];
  const identities = await lookUp(
    groups.map((group) => group.code),
    options,
  );
  const lines = [...identities.values()];
  const model = lines.length
    ? createCatalog(await readCartProducts(lines, options), { categories: [] })
    : undefined;
  const items: CartLine[] = [];
  const rows = groups.map((group): CartImportRow => {
    const base = { code: group.code, quantity: 0, requested: group.requested, rows: group.rows };
    const identity = identities.get(group.code);
    const product: CatalogProduct | undefined =
      identity === undefined ? undefined : model?.getProductById(identity.productId);
    if (identity === undefined || product === undefined) {
      return { ...base, status: "unknown" };
    }
    const request = { ...identity, sku: group.code };
    const resolved = resolveCartLine(
      { ...request, quantity: group.requested },
      product,
      backorders,
    );
    if ("reason" in resolved) {
      return { ...base, status: skipStatus[resolved.reason] };
    }
    const quantity = backorders
      ? typedOrderQuantity(resolved, group.requested, true)
      : normalizeOrderQuantity(resolved, group.requested);
    // Two fractional rows must not accidentally form a valid whole-piece request.
    if (
      quantity === undefined ||
      (backorders &&
        group.fractional &&
        resolved.unit.trim().toLowerCase() === "ks" &&
        Number.isInteger(resolved.quantityStep ?? resolved.minimumQuantity))
    ) {
      return { ...base, status: "invalid", unit: resolved.unit };
    }
    const described = { ...base, name: labelOf(resolved), quantity, unit: resolved.unit };
    if (quantity <= 0) {
      return { ...described, status: "out-of-stock" };
    }
    // The price tier follows the corrected quantity, as it will in the cart.
    const line =
      quantity === group.requested
        ? resolved
        : resolveCartLine({ ...request, quantity }, product, backorders);
    if ("reason" in line) {
      return { ...base, status: skipStatus[line.reason] };
    }
    items.push(line);
    return {
      ...described,
      ...adjustmentOf(resolved, group.requested, quantity, backorders),
      status: quantity === group.requested ? "ok" : "adjusted",
    };
  });
  return { items, rows };
};
