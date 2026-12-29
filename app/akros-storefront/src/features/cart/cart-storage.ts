import { OrderCutSnapshotSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { Effect, Option, Result, Schema } from "effect";

import type { CartLine, CartState } from "./cart-state";
import {
  CartDealerDiscountSchema,
  CartCutRequestSchema,
  CartPriceGroupStampSchema,
  createEmptyCart,
  normalizeOrderQuantity,
} from "./cart-state";

const positiveQuantity = Schema.Finite.check(Schema.isGreaterThan(0));
const nonNegativePrice = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// Invalid optional metadata must not discard an otherwise usable stored line.
const storedOptional = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(schema).pipe(
    Schema.catchDecoding<Schema.optionalKey<S>>(() => Effect.succeed(Option.none())),
  );

const storedLineSchema = Schema.Struct({
  cut: Schema.optionalKey(CartCutRequestSchema),
  cutQuote: storedOptional(OrderCutSnapshotSchema),
  dealerDiscount: storedOptional(CartDealerDiscountSchema),
  imageAlt: Schema.String,
  imageSrc: Schema.String,
  lengthMm: storedOptional(positiveQuantity),
  minimumQuantity: positiveQuantity,
  name: Schema.String,
  parcelWeightGrams: storedOptional(positiveQuantity),
  priceExcludingVatMinor: storedOptional(nonNegativePrice),
  priceGroupStamp: storedOptional(CartPriceGroupStampSchema),
  priceMinor: nonNegativePrice,
  productId: Schema.String,
  quantity: positiveQuantity,
  quantityPriceFrom: storedOptional(positiveQuantity),
  quantityStep: storedOptional(positiveQuantity),
  sku: Schema.String,
  slug: Schema.String,
  stockCount: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  unit: Schema.String,
  unitWeightKg: storedOptional(positiveQuantity),
  variantId: storedOptional(Schema.String),
  variantLabel: storedOptional(Schema.String),
  vatRate: storedOptional(Schema.Finite.check(Schema.isBetween({ maximum: 100, minimum: 0 }))),
  yourPrice: storedOptional(Schema.Literal(true)),
});

const storedCartSchema = Schema.fromJsonString(
  Schema.Struct({ lines: Schema.Array(Schema.Unknown), version: Schema.Literal(3) }),
);

const parseStoredLine = (
  candidate: (typeof storedCartSchema.Type.lines)[number],
  backorders: boolean,
): CartLine | undefined => {
  if (
    Schema.is(Schema.JsonObject)(candidate) &&
    ("cutLengthMm" in candidate || "pieceCount" in candidate || "catalogSelection" in candidate)
  ) {
    return undefined;
  }
  const decoded = Schema.decodeUnknownResult(storedLineSchema)(candidate);
  if (Result.isFailure(decoded)) {
    return undefined;
  }
  const line: CartLine = { ...decoded.success };
  if (line.priceExcludingVatMinor !== undefined && line.priceExcludingVatMinor > line.priceMinor) {
    delete line.priceExcludingVatMinor;
  }
  if (line.cut !== undefined) {
    const length = line.cut.cutLengthMm * line.cut.pieceCount;
    if (
      line.unit !== "m" ||
      line.variantId === undefined ||
      !Number.isSafeInteger(length) ||
      length / 1000 !== line.quantity
    ) {
      return undefined;
    }
    if (
      line.cutQuote?.cutLengthMm !== line.cut.cutLengthMm ||
      line.cutQuote.pieceCount !== line.cut.pieceCount
    ) {
      delete line.cutQuote;
    }
    return line;
  }
  delete line.cutQuote;
  const quantity = normalizeOrderQuantity(line, line.quantity, backorders);
  return quantity > 0 ? { ...line, quantity } : undefined;
};

export const parseStoredCart = (value: string | null, backorders = false): CartState => {
  const parsed = Schema.decodeUnknownResult(storedCartSchema)(value);
  if (Result.isFailure(parsed)) {
    return createEmptyCart();
  }

  const lines = parsed.success.lines.flatMap((candidate) => {
    const line = parseStoredLine(candidate, backorders);
    return line === undefined ? [] : [line];
  });
  return { lines, version: 3 };
};
