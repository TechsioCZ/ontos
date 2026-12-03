import { Option, Schema } from "effect";
import { OrderCutSnapshotSchema } from "@app/merchandise/domain/merchandise-model";
import {
  CartCutRequestSchema,
  type CartState,
  createEmptyCart,
  normalizeOrderQuantity,
} from "./cart-state";

const decodeCutRequest = Schema.decodeUnknownOption(CartCutRequestSchema, {
  onExcessProperty: "error",
});
const decodeCutQuote = Schema.decodeUnknownOption(OrderCutSnapshotSchema, {
  onExcessProperty: "error",
});

export const parseStoredCart = (value: string | null): CartState => {
  if (!value) return createEmptyCart();

  try {
    const parsed = JSON.parse(value) as Partial<CartState>;
    if (parsed.version !== 3 || !Array.isArray(parsed.lines)) return createEmptyCart();

    return {
      version: 3,
      lines: parsed.lines.flatMap((line) => {
        if (
          typeof line?.productId !== "string" ||
          typeof line.slug !== "string" ||
          typeof line.name !== "string" ||
          typeof line.sku !== "string" ||
          typeof line.imageSrc !== "string" ||
          typeof line.imageAlt !== "string" ||
          typeof line.unit !== "string" ||
          typeof line.priceMinor !== "number" ||
          typeof line.stockCount !== "number" ||
          typeof line.minimumQuantity !== "number" ||
          !Number.isSafeInteger(line.priceMinor) ||
          line.priceMinor < 0 ||
          !Number.isFinite(line.stockCount) ||
          line.stockCount < 0 ||
          !Number.isFinite(line.minimumQuantity) ||
          line.minimumQuantity <= 0 ||
          !Number.isFinite(line.quantity) ||
          line.quantity <= 0
        ) {
          return [];
        }
        if ("cutLengthMm" in line || "pieceCount" in line || "catalogSelection" in line) return [];

        const item = {
          ...(typeof line.unitWeightKg === "number" &&
          Number.isFinite(line.unitWeightKg) &&
          line.unitWeightKg > 0
            ? { unitWeightKg: line.unitWeightKg }
            : {}),
          productId: line.productId,
          ...(typeof line.variantId === "string" ? { variantId: line.variantId } : {}),
          slug: line.slug,
          name: line.name,
          sku: line.sku,
          imageSrc: line.imageSrc,
          imageAlt: line.imageAlt,
          unit: line.unit,
          minimumQuantity: line.minimumQuantity,
          ...(typeof line.quantityStep === "number" &&
          Number.isFinite(line.quantityStep) &&
          line.quantityStep > 0
            ? { quantityStep: line.quantityStep }
            : {}),
          priceMinor: line.priceMinor,
          ...(Number.isSafeInteger(line.priceExcludingVatMinor) &&
          (line.priceExcludingVatMinor ?? -1) >= 0 &&
          (line.priceExcludingVatMinor ?? Infinity) <= line.priceMinor
            ? { priceExcludingVatMinor: line.priceExcludingVatMinor }
            : {}),
          ...(typeof line.vatRate === "number" &&
          Number.isFinite(line.vatRate) &&
          line.vatRate >= 0 &&
          line.vatRate <= 100
            ? { vatRate: line.vatRate }
            : {}),
          stockCount: line.stockCount,
          ...(line.yourPrice === true ? { yourPrice: true as const } : {}),
          ...(typeof line.variantLabel === "string" ? { variantLabel: line.variantLabel } : {}),
        };
        if ("cut" in line) {
          const cut = Option.getOrUndefined(decodeCutRequest(line.cut));
          if (!cut || item.unit !== "m" || !item.variantId) return [];
          const orderedLengthMm = cut.cutLengthMm * cut.pieceCount;
          if (!Number.isSafeInteger(orderedLengthMm) || orderedLengthMm / 1000 !== line.quantity)
            return [];
          const offer = Option.getOrUndefined(decodeCutQuote(line.cutQuote));
          const cutQuote =
            offer?.cutLengthMm === cut.cutLengthMm && offer.pieceCount === cut.pieceCount
              ? offer
              : undefined;
          return [
            {
              ...item,
              cut,
              ...(cutQuote === undefined ? {} : { cutQuote }),
              quantity: line.quantity,
            },
          ];
        }

        const quantity = normalizeOrderQuantity(item, line.quantity);

        return quantity > 0 ? [{ ...item, quantity }] : [];
      }),
    };
  } catch {
    return createEmptyCart();
  }
};
