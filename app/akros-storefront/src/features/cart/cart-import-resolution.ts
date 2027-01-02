import { customerCartHeaders } from "@/features/account/header-session";
import { CartDraftLineSchema } from "@app/merchandise-storefront-contracts/storefront-order";
import { flow, Option, Schema } from "effect";
import type { CartImportReason, CartImportStatus } from "@/ontos/cart-import";
import { hasVerifiedPrices, isCartQuote } from "@/ontos/cart-quote";
import { marketRequestHeaders } from "@/ontos/market-locale";
import type { CartFileParse } from "./cart-file";
import { combineCarts } from "./cart-collection";
import { cartLineKey, createEmptyCart } from "./cart-state";
import type { CartLine, CartState } from "./cart-state";

const statuses = [
  "ok",
  "adjusted",
  "invalid",
  "unknown",
  "out-of-stock",
  "price-unavailable",
  "availability-unknown",
] as const satisfies readonly CartImportStatus[];

const reasons = ["minimum", "multiple", "stock"] as const satisfies readonly CartImportReason[];

// Like the repeat order boundary: the fields the cart needs are checked, the snapshot is kept whole.
const isImportItem = Schema.is(
  Schema.Struct({
    priceMinor: Schema.Number.check(Schema.isInt()),
    productId: Schema.String,
    quantity: Schema.Number.check(Schema.isFinite()),
    sku: Schema.String,
    unit: Schema.String,
  }),
);
const decodeResolution = Schema.decodeUnknownOption(
  Schema.Struct({
    items: Schema.Array(
      Schema.declare<CartLine>((value): value is CartLine => isImportItem(value)),
    ),
    rows: Schema.Array(
      Schema.Struct({
        code: Schema.String,
        limit: Schema.optionalKey(Schema.Number),
        name: Schema.optionalKey(Schema.String),
        quantity: Schema.Number,
        reason: Schema.optionalKey(Schema.Literals(reasons)),
        requested: Schema.Number,
        rows: Schema.Array(Schema.Number),
        status: Schema.Literals(statuses),
        unit: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
/** The `/api/ontos/cart/import` body, or null when it is not a resolution. */
export const parseCartImportResolution = flow(decodeResolution, Option.getOrNull);
export type CartImportPreview = NonNullable<ReturnType<typeof parseCartImportResolution>>;

/** Resolves the read rows of a file through `/api/ontos/cart/import`; throws when the shop cannot answer. */
export const resolveCartFile = async (file: CartFileParse, signal: AbortSignal) => {
  const response = await fetch("/api/ontos/cart/import", {
    body: JSON.stringify({ rows: file.rows }),
    cache: "no-store",
    headers: { "content-type": "application/json", ...marketRequestHeaders() },
    method: "POST",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  const resolution = response.ok ? parseCartImportResolution(await response.json()) : null;
  if (!resolution) {
    throw new Error("Cart import was not resolved");
  }
  return resolution;
};

export type CartImportMode = "merge" | "replace";

const isDraftLine = Schema.is(CartDraftLineSchema);
const sameCode = (left: string, right: string) =>
  left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;

const coversSource = (file: CartFileParse, rows: CartImportPreview["rows"]) => {
  const pending = new Map(file.rows.map((row) => [row.row, row]));
  if (pending.size !== file.rows.length) {
    return false;
  }
  for (const row of rows) {
    let requested = 0;
    for (const number of row.rows) {
      const source = pending.get(number);
      if (!source || !sameCode(source.code, row.code)) {
        return false;
      }
      pending.delete(number);
      requested += Math.round(source.quantity * 1_000_000);
    }
    if (!row.rows.length || requested / 1_000_000 !== row.requested) {
      return false;
    }
  }
  return pending.size === 0;
};

/** A merge may skip explicitly rejected rows. Replacement must account for the entire source. */
export const prepareAkrosCartImport = (
  cart: CartState,
  file: CartFileParse,
  { items, rows }: CartImportPreview,
  mode: CartImportMode,
): CartState | null => {
  const valid = rows.filter((row) => row.status === "ok" || row.status === "adjusted");
  if (
    file.truncated ||
    !items.length ||
    !coversSource(file, rows) ||
    (mode === "replace" && (file.invalid.length || valid.length !== rows.length)) ||
    valid.length !== items.length ||
    !items.every((item, index) => {
      const row = valid[index];
      return (
        isDraftLine(item) &&
        !item.cut &&
        !item.cutQuote &&
        sameCode(item.sku, row.code) &&
        item.quantity === row.quantity &&
        (row.status !== "ok" || row.quantity === row.requested)
      );
    }) ||
    new Set(items.map(cartLineKey)).size !== items.length
  ) {
    return null;
  }
  return combineCarts(mode === "merge" ? cart : createEmptyCart(), [...items], true);
};

/** Quote the complete proposed cart as the recipient, including any newly reached quantity tier. */
export const quoteCartImport = async (
  cart: CartState,
  signal: AbortSignal,
): Promise<CartState | null> => {
  const response = await fetch("/api/ontos/cart", {
    body: JSON.stringify({ cart }),
    cache: "no-store",
    headers: {
      "content-type": "application/json",
      ...marketRequestHeaders(),
      ...customerCartHeaders(),
    },
    method: "POST",
    signal,
  });
  const quote: unknown = response.ok ? await response.json() : null;
  if (
    !isCartQuote(quote) ||
    quote.priceChanged ||
    !hasVerifiedPrices(quote) ||
    (quote.lineIssues?.length ?? 0) > 0 ||
    (quote.issues.length > 0 && !quote.belowMinimum) ||
    quote.cart.lines.length !== cart.lines.length ||
    !quote.cart.lines.every((line, index) => {
      const expected = cart.lines[index];
      return (
        isDraftLine(line) &&
        line.priceMinor > 0 &&
        cartLineKey(line) === cartLineKey(expected) &&
        line.sku === expected.sku &&
        line.quantity === expected.quantity
      );
    })
  ) {
    return null;
  }
  return quote.cart;
};
