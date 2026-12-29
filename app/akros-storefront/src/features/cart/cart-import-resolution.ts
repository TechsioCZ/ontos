import { flow, Option, Schema } from "effect";
import type { CartImportReason, CartImportStatus } from "@/ontos/cart-import";
import { marketRequestHeaders } from "@/ontos/market-locale";
import type { CartFileParse } from "./cart-file";
import type { CartLine } from "./cart-state";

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
export const resolveCartFile = async (file: CartFileParse) => {
  const response = await fetch("/api/ontos/cart/import", {
    body: JSON.stringify({ rows: file.rows }),
    cache: "no-store",
    headers: { "content-type": "application/json", ...marketRequestHeaders() },
    method: "POST",
    signal: AbortSignal.timeout(30_000),
  });
  const resolution = response.ok ? parseCartImportResolution(await response.json()) : null;
  if (!resolution) {
    throw new Error("Cart import was not resolved");
  }
  return resolution;
};
