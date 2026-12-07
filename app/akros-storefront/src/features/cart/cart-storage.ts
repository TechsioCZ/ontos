import { Effect, Option, Result, Schema } from "effect";

import type { CartLine, CartState } from "./cart-state";
import { createEmptyCart, normalizeOrderQuantity } from "./cart-state";

const positiveQuantity = Schema.Finite.check(Schema.isGreaterThan(0));
const nonNegativePrice = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// Invalid optional metadata must not discard an otherwise usable stored line.
const storedOptional = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(schema).pipe(
    Schema.catchDecoding<Schema.optionalKey<S>>(() => Effect.succeed(Option.none())),
  );

const storedLineSchema = Schema.Struct({
  imageAlt: Schema.String,
  imageSrc: Schema.String,
  minimumQuantity: positiveQuantity,
  name: Schema.String,
  priceExcludingVatMinor: storedOptional(nonNegativePrice),
  priceMinor: nonNegativePrice,
  productId: Schema.String,
  quantity: positiveQuantity,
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

export const parseStoredCart = (value: string | null): CartState => {
  const parsed = Schema.decodeUnknownResult(storedCartSchema)(value);
  if (Result.isFailure(parsed)) {
    return createEmptyCart();
  }

  const lines: CartLine[] = [];
  for (const candidate of parsed.success.lines) {
    const decoded = Schema.decodeUnknownResult(storedLineSchema)(candidate);
    if (Result.isFailure(decoded)) {
      continue;
    }
    const line: CartLine = { ...decoded.success };
    if (
      line.priceExcludingVatMinor !== undefined &&
      line.priceExcludingVatMinor > line.priceMinor
    ) {
      delete line.priceExcludingVatMinor;
    }
    const quantity = normalizeOrderQuantity(line, line.quantity);
    if (quantity > 0) {
      lines.push({ ...line, quantity });
    }
  }
  return { lines, version: 3 };
};
