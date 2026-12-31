import "server-only";
import { isWholeSalesUnit } from "@app/merchandise-storefront-contracts/order-quantity";
import { getBrandId } from "@/brand/market-policy";
import type { OperationOptions } from "@ontos/storefront-runtime";
import {
  getMaximumOrderQuantity,
  normalizeOrderQuantity,
  typedOrderQuantity,
} from "@/features/cart/cart-state";
import type { CartFileRow } from "@/features/cart/cart-file";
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
const currentCatalog = { readCartProducts, readProducts };

const sameCode = (left: string, right: string) =>
  left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;

/** A product hit names one variant only when the product has exactly one. */
const onlyVariantOf = (match: CatalogSearchMatch | undefined) =>
  match?.kind === "product" || match?.kind === "unattributed" ? match.onlyVariant : undefined;

/** The orderable item whose SKU is exactly `code`: a variant the search attributed, or a product without variants. */
const identityOf = async (
  code: string,
  products: readonly CatalogProduct[],
): Promise<{ productId: string; variantId?: string } | undefined> => {
  const matches = await readSearchVariantMatches(products, code);
  for (const product of products) {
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

const lookUp = async (
  codes: readonly string[],
  options: OperationOptions,
  search: typeof readProducts,
) => {
  const found = new Map<string, { productId: string; variantId?: string }>();
  let next = 0;
  // Each worker takes the next code when its previous lookup is answered.
  const worker = async (): Promise<void> => {
    if (next >= codes.length) {
      return;
    }
    const code = codes[next];
    next += 1;
    const page = await search({ page: 1, pageSize: 6, q: code }, "card", false, options);
    const identity = await identityOf(code, page.products);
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

const requiresWholePieces = (line: CartLine) =>
  isWholeSalesUnit(line.unit) ||
  (line.unit.trim().toLowerCase() === "ks" &&
    Number.isInteger(line.quantityStep ?? line.minimumQuantity));

const summarize = (code: string, entries: readonly CartFileRow[]) => ({
  code,
  quantity: 0,
  requested:
    entries.reduce((sum, entry) => sum + Math.round(entry.quantity * 1_000_000), 0) / 1_000_000,
  rows: entries.map((entry) => entry.row),
});

/**
 * Resolves an imported order list (code = storefront SKU, quantity in sales units) against the current catalogue of
 * the active market: exact SKU matches only, quantities corrected to the item's minimum, multiple and stock with the
 * cart's own rule. Nothing is stored; the browser adds the items and the cart quote re-checks them in OntOS.
 */
export const resolveCartImport = async (
  input: readonly CartFileRow[],
  options: OperationOptions,
  catalog = currentCatalog,
): Promise<CartImportResolution> => {
  const backorders = getBrandId() === "akros";
  const grouped = new Map<string, { code: string; entries: CartFileRow[] }>();
  for (const entry of input) {
    const code = entry.code.trim();
    const key = code.toUpperCase();
    const group = grouped.get(key);
    if (group) {
      group.entries.push(entry);
    } else {
      grouped.set(key, { code, entries: [entry] });
    }
  }
  const groups = [...grouped.values()];
  const identities = await lookUp(
    groups.map((group) => group.code),
    options,
    catalog.readProducts,
  );
  const lines = [...identities.values()];
  const model = lines.length
    ? createCatalog(await catalog.readCartProducts(lines, options), { categories: [] })
    : undefined;
  const items: CartLine[] = [];
  const invalid: CartImportRow[] = [];
  const rows = groups.flatMap(({ code, entries }): CartImportRow | CartImportRow[] => {
    let base = summarize(code, entries);
    const identity = identities.get(code);
    const product: CatalogProduct | undefined =
      identity === undefined ? undefined : model?.getProductById(identity.productId);
    if (identity === undefined || product === undefined) {
      return { ...base, status: "unknown" };
    }
    const request = { ...identity, sku: code };
    const resolved = resolveCartLine({ ...request, quantity: base.requested }, product, backorders);
    // Search can be cached; only the fresh record can confirm that this is still the requested SKU.
    if (!sameCode(resolved.sku, code)) {
      return { ...base, status: "unknown" };
    }
    if ("reason" in resolved) {
      return { ...base, status: skipStatus[resolved.reason] };
    }
    // Validate whole pieces per source row, before duplicates can mask or contaminate one another.
    if (backorders && requiresWholePieces(resolved)) {
      const whole: CartFileRow[] = [];
      for (const entry of entries) {
        if (Number.isInteger(entry.quantity)) {
          whole.push(entry);
        } else {
          invalid.push({ ...summarize(code, [entry]), status: "invalid", unit: resolved.unit });
        }
      }
      if (!whole.length) {
        return [];
      }
      if (whole.length !== entries.length) {
        base = summarize(code, whole);
      }
    }
    const quantity = backorders
      ? typedOrderQuantity(resolved, base.requested, true)
      : normalizeOrderQuantity(resolved, base.requested);
    if (quantity === undefined) {
      return { ...base, status: "invalid", unit: resolved.unit };
    }
    const described = { ...base, name: labelOf(resolved), quantity, unit: resolved.unit };
    if (quantity <= 0) {
      return { ...described, status: "out-of-stock" };
    }
    // The price tier follows the corrected quantity, as it will in the cart.
    const line =
      quantity === resolved.quantity
        ? resolved
        : resolveCartLine({ ...request, quantity }, product, backorders);
    if ("reason" in line) {
      return { ...base, status: skipStatus[line.reason] };
    }
    items.push(line);
    return {
      ...described,
      ...adjustmentOf(resolved, base.requested, quantity, backorders),
      status: quantity === base.requested ? "ok" : "adjusted",
    };
  });
  return { items, rows: [...rows, ...invalid] };
};
