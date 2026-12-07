import { Option, Schema } from "effect";

const nonBlank = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));
const reference = Schema.Struct({
  productId: Schema.mutableKey(nonBlank),
  productSlug: Schema.mutableKey(nonBlank),
  variantId: Schema.mutableKey(Schema.NullOr(nonBlank)),
});
const decodeSnapshot = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const decodeReference = Schema.decodeUnknownOption(reference);

export type ProductVariantReference = typeof reference.Type;

export const parseVariantReferences = (
  snapshot: string | null | undefined,
): ProductVariantReference[] => {
  const decoded = decodeSnapshot(snapshot ?? "null");
  if (Option.isNone(decoded)) {
    return [];
  }
  const seen = new Set<string>();
  return decoded.value.flatMap((item) => {
    const parsed = decodeReference(item);
    if (Option.isNone(parsed)) {
      return [];
    }
    const { productId, variantId } = parsed.value;
    const key = JSON.stringify([productId, variantId]);
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    return [parsed.value];
  });
};

export const replaceProductReferences = (
  current: ProductVariantReference[],
  productId: string,
  selected: ProductVariantReference[],
): ProductVariantReference[] =>
  parseVariantReferences(
    JSON.stringify([
      ...current.filter((item) => item.productId !== productId),
      ...selected.filter((item) => item.productId === productId),
    ]),
  );
