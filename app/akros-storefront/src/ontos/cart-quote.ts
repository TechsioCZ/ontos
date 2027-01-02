import { OrderCutSnapshotSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { Schema } from "effect";
import {
  CartDealerDiscountSchema,
  CartCutRequestSchema,
  CartPriceGroupStampSchema,
} from "@/features/cart/cart-state";
import type { CartState } from "@/features/cart/cart-state";

export interface QuoteLineIssue {
  belowPackage?: { firstOrderableQuantity: number; stockOnHand: number; unit: string };
  code: string;
  message: string;
  productId: string;
  variantId?: string;
}
/** The displayed minimum is not a charge. Only the owner can replace it with a final price. */
export const ShippingFromMinorSchema = Schema.Int.check(Schema.isGreaterThan(0));
export const QuoteTotalsSchema = Schema.Struct({
  netMinor: Schema.Number,
  paymentMinor: Schema.optional(Schema.Number),
  shippingFromMinor: Schema.optionalKey(ShippingFromMinorSchema),
  shippingMinor: Schema.NullOr(Schema.Number),
  totalMinor: Schema.Number,
  totalVatMinor: Schema.Number,
}).check(
  Schema.makeFilter(
    (totals) =>
      totals.shippingFromMinor === undefined ||
      (totals.shippingMinor === 0 && (totals.paymentMinor ?? 0) === 0),
  ),
);
export interface Quote {
  /** All lines and totals verified, but the discounted goods alone fall short of the order minimum. */
  belowMinimum?: true;
  canCheckout: boolean;
  cart: CartState;
  issues: string[];
  lineIssues?: QuoteLineIssue[];
  /** The cart asked about carries another price than `cart`, which has the current ones. */
  priceChanged: boolean;
  totals?: typeof QuoteTotalsSchema.Type | null;
}

const quoteLine = Schema.Struct({
  cut: Schema.optionalKey(CartCutRequestSchema),
  cutQuote: Schema.optionalKey(OrderCutSnapshotSchema),
  dealerDiscount: Schema.optionalKey(CartDealerDiscountSchema),
  imageAlt: Schema.String,
  imageSrc: Schema.String,
  lengthMm: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  minimumQuantity: Schema.Number,
  name: Schema.String,
  parcelWeightGrams: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  priceExcludingVatMinor: Schema.optional(Schema.Number),
  priceGroupStamp: Schema.optionalKey(CartPriceGroupStampSchema),
  priceMinor: Schema.Number,
  productId: Schema.String,
  quantity: Schema.Number,
  quantityPriceFrom: Schema.optional(Schema.Number),
  quantityStep: Schema.optional(Schema.Number),
  sku: Schema.String,
  slug: Schema.String,
  stockCount: Schema.Number,
  unit: Schema.String,
  unitWeightKg: Schema.optional(Schema.Number),
  variantId: Schema.optional(Schema.String),
  variantLabel: Schema.optional(Schema.String),
  vatRate: Schema.optional(Schema.Number),
  yourPrice: Schema.optional(Schema.Literal(true)),
});
/** A `/api/ontos/cart` answer: the owner's verdict on the exact cart, delivery and payment. */
export const isCartQuote = Schema.is(
  Schema.Struct({
    belowMinimum: Schema.optionalKey(Schema.Literal(true)),
    canCheckout: Schema.Boolean,
    cart: Schema.Struct({
      lines: Schema.mutable(Schema.Array(quoteLine)),
      version: Schema.Literal(3),
    }),
    issues: Schema.mutable(Schema.Array(Schema.String)),
    lineIssues: Schema.optional(
      Schema.mutable(
        Schema.Array(
          Schema.Struct({
            belowPackage: Schema.optional(
              Schema.Struct({
                firstOrderableQuantity: Schema.Number,
                stockOnHand: Schema.Number,
                unit: Schema.String,
              }),
            ),
            code: Schema.String,
            message: Schema.String,
            productId: Schema.String,
            variantId: Schema.optional(Schema.String),
          }),
        ),
      ),
    ),
    priceChanged: Schema.Boolean,
    totals: Schema.optional(Schema.NullOr(QuoteTotalsSchema)),
  }),
);

/** Pricing and cart edits remain available below the order minimum. Only canCheckout permits checkout. */
export const hasVerifiedPrices = (quote: Pick<Quote, "belowMinimum" | "canCheckout">) =>
  quote.canCheckout || quote.belowMinimum === true;
