import { describe, expect, it } from "vitest";
import { projectProducts } from "@/ontos/catalog-projection";
import { getCartSubtotal, getLineTotal } from "@/features/cart/cart-state";
import type { CartLine } from "@/features/cart/cart-state";
import { createCheckoutDraft, getCheckoutTotals } from "@/features/checkout/checkout-state";

/**
 * The EUR market record merchandise serves for its coffee fixture (verticals/merchandise tests/unit/market-offers.test.ts,
 * "an EUR shopper is charged exactly the gross the market shows"): 258,04 Kč net × 0,04 → 10,30 € net on the 10-cent
 * rounding, shown at 10,30 € + 12 % = 11,54 €. That test pins these numbers and the stored order; this one the shop.
 */
const eurRecord = {
  active: true,
  availability: "IN_STOCK",
  currency: "EUR",
  id: "p1",
  name: "Etiopie",
  published: true,
  slug: "etiopie",
  variantRecords: [
    {
      active: true,
      availability: "IN_STOCK",
      grossPriceMinor: 1154,
      id: "u1-v1",
      priceMinor: 1030,
      sku: "ETH-250",
      stockOnHand: 10,
    },
  ],
  vatRate: 12,
};

describe("an EUR shopper is charged exactly what the shop shows", () => {
  it("the product page, the cart line and the recap agree with the owner's order to the cent", () => {
    const {
      products: [product],
    } = projectProducts({
      market: { configured: true, currency: "EUR", marketId: "akros-sk" },
      products: [eurRecord],
    });
    const variant = product?.detail.variants[0];
    // The product page shows the gross derived from the market net.
    expect(variant?.priceMinor).toBe(1154);
    // The cart line takes the net of the tier the shown gross belongs to, as the purchase form does.
    const net = variant?.priceTiers.find(
      (tier) => tier.priceMinor === variant.priceMinor,
    )?.priceExcludingVatMinor;
    expect(net).toBe(1030);
    const line = (quantity: number): CartLine => ({
      imageAlt: "",
      imageSrc: "",
      minimumQuantity: 1,
      name: "Etiopie",
      priceExcludingVatMinor: net,
      priceMinor: variant?.priceMinor ?? 0,
      productId: "p1",
      quantity,
      sku: "ETH-250",
      slug: "etiopie",
      stockCount: 10,
      unit: "ks",
      variantId: "u1-v1",
      vatRate: 12,
    });
    // One piece in the cart costs exactly the price the product page showed.
    expect(getLineTotal(line(1))).toBe(1154);
    // The recap's goods, net first: 2 × 10,30 € = 20,60 € + 12 % (2,47 €) = 23,07 €. With the 3,20 € shipping that is
    // the 26,27 € merchandise stores for this order ("PlaceStorefrontOrder reprices, totals and stores the order in
    // the market currency").
    const cart = { lines: [line(2)], version: 3 as const };
    expect(getCartSubtotal(cart)).toBe(2307);
    expect(getCheckoutTotals(cart, createCheckoutDraft(), []).subtotal).toBe(2307);
    expect((getCartSubtotal(cart) ?? 0) + 320).toBe(2627);
  });
});
