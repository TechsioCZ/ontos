import { quoteAkrosShipping } from "@app/merchandise-storefront-contracts/akros-shipping";
import type { AkrosParcelSettings } from "@app/merchandise-storefront-contracts/akros-shipping";
import { getCartSubtotal } from "../cart/cart-state";
import type { CartState } from "../cart/cart-state";
import type { DeliveryMethod, PaymentMethod } from "./checkout-state";

export interface ShippingOptions {
  methods: DeliveryMethod[];
  parcelTariffs?: AkrosParcelSettings | undefined;
  paymentMethods: PaymentMethod[];
}

/** Reprice the list and the pre-submit check identically. Merchandise independently verifies the snapshots. */
export const shippingForCart = (
  options: ShippingOptions | null,
  cart: CartState,
  deliveryId: string,
): ShippingOptions | null => {
  if (options === null) {
    return null;
  }
  const { parcelTariffs } = options;
  const toptrans =
    deliveryId === "TOPTRANS" &&
    options.methods.some(
      (offer) =>
        offer.id === deliveryId && (offer.fromMinor !== undefined || parcelTariffs !== undefined),
    );
  if (parcelTariffs === undefined && !toptrans) {
    return options;
  }
  const subtotal = getCartSubtotal(cart);
  const lines = cart.lines.map(({ cut, lengthMm, parcelWeightGrams, quantity }) => {
    const length = cut?.cutLengthMm ?? lengthMm;
    return {
      lengthCm: length === undefined ? undefined : length / 10,
      quantity,
      unitWeightGrams: parcelWeightGrams,
    };
  });
  // AKROS freight includes COD even before its exact price is known.
  let codMinor: number | null | undefined = toptrans ? 0 : undefined;
  const methods = options.methods.flatMap((offer) => {
    const method = offer.id;
    if (parcelTariffs === undefined || (method !== "PPL" && method !== "DPD")) {
      return [offer];
    }
    const quote =
      subtotal === null
        ? null
        : quoteAkrosShipping(
            { ...parcelTariffs[method], method },
            { discountedGoodsGrossMinor: subtotal, lines },
          );
    if (quote === null || quote.grossPriceMinor === null) {
      return [];
    }
    if (method === deliveryId) {
      ({ codMinor } = quote);
    }
    return [{ ...offer, priceMinor: quote.grossPriceMinor }];
  });
  const paymentMethods = options.paymentMethods.flatMap((payment) => {
    if (payment.id !== "CASH_ON_DELIVERY" || codMinor === undefined) {
      return [payment];
    }
    return codMinor === null ? [] : [{ ...payment, priceMinor: codMinor }];
  });
  return { methods, paymentMethods };
};
