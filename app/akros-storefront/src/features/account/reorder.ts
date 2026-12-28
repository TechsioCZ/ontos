import { flow, Option, Schema } from "effect";
import type { CartLine, CartState } from "@/features/cart/cart-state";
import { addCartItems } from "@/features/cart/cart-state";
import type { Dictionary } from "@/i18n";
import type { ReorderResolution, ReorderSkipReason } from "@/ontos/reorder";

export interface ReorderResult {
  addedLines: number;
  notices: string[];
}

const skipNotice = (cs: Dictionary, sku: string, reason: ReorderSkipReason) => {
  if (reason === "price-unavailable") {
    return cs.account.reorder.priceUnavailable(sku);
  }
  if (reason === "availability-unknown") {
    return cs.account.reorder.availabilityUnknown(sku);
  }
  if (reason === "configure-cut") {
    return cs.account.reorder.configureCut(sku);
  }
  return cs.account.reorder.notOffered(sku);
};

// The response boundary historically validates these fields only. Keep the original line snapshots,
// including their remaining cart fields, rather than stripping or newly rejecting owner metadata.
const isReorderItem = Schema.is(
  Schema.Struct({
    priceMinor: Schema.Number.check(Schema.isInt()),
    productId: Schema.String,
    quantity: Schema.Number.check(Schema.isFinite()),
    sku: Schema.String,
    unit: Schema.String,
  }),
);
const reorderItem = Schema.declare<CartLine>((cause): cause is CartLine => isReorderItem(cause));
const skippedLine = Schema.declare(
  Schema.is(
    Schema.Struct({
      reason: Schema.Literals([
        "not-offered",
        "price-unavailable",
        "availability-unknown",
        "configure-cut",
      ]),
      sku: Schema.String,
    }),
  ),
);
const decodeReorderResolution = Schema.decodeUnknownOption(
  Schema.Struct({
    items: Schema.declare(Schema.is(Schema.mutable(Schema.Array(reorderItem)))),
    skipped: Schema.declare(Schema.is(Schema.mutable(Schema.Array(skippedLine)))),
  }),
);

/** The `/api/ontos/account/reorder` body, or null when it is not a resolution. */
export const parseReorderResolution = flow(decodeReorderResolution, Option.getOrNull);

/**
 * Adds the resolved order lines to `cart` the way the cart provider's `reorder` action does (merging matching
 * variants, never reducing existing quantities, limited by stock and order quantities) and words the outcome.
 */
export const prepareReorder = (
  cart: CartState,
  resolution: ReorderResolution,
  cs: Dictionary,
  backorders = false,
) => {
  const { addedLines, notices } = addCartItems(cart, resolution.items, backorders);
  return {
    items: resolution.items,
    result: {
      addedLines,
      notices: [
        ...resolution.skipped.map((entry) => skipNotice(cs, entry.sku, entry.reason)),
        ...notices.map((notice) =>
          notice.kind === "unorderable"
            ? cs.account.reorder.unorderable(notice.sku)
            : cs.account.reorder.limited(notice.added, notice.requested, notice.unit, notice.sku),
        ),
      ],
    } satisfies ReorderResult,
  };
};
