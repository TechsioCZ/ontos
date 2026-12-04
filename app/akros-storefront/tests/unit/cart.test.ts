import { describe, expect, it } from "vitest";

import {
  cartReducer,
  createEmptyCart,
  getCartItemCount,
  getMaximumOrderQuantity,
  getCartSubtotal,
  normalizeOrderQuantity,
} from "@/features/cart/cart-state";
import type { CartItemSnapshot } from "@/features/cart/cart-state";

const screw: CartItemSnapshot = {
  imageAlt: "Screw",
  imageSrc: "/screw.png",
  minimumQuantity: 1,
  name: "Screw",
  priceMinor: 1290,
  productId: "product-screw",
  sku: "SKU-1",
  slug: "screw",
  stockCount: 100,
  unit: "ks",
};

const variant = (id: string, priceMinor = 194): CartItemSnapshot => ({
  ...screw,
  priceMinor,
  productId: "product-hex-bolt",
  variantId: id,
  variantLabel: id,
});

describe("local demo cart", () => {
  it("adds a new product and merges subsequent quantities", () => {
    const once = cartReducer(createEmptyCart(), { item: screw, quantity: 1, type: "add" });
    const three = cartReducer(once, { item: screw, quantity: 2, type: "add" });

    expect(three.lines).toEqual([{ ...screw, quantity: 3 }]);
    expect(getCartItemCount(three)).toBe(1);
  });

  it("keeps separately selected product variants as distinct cart lines", () => {
    const firstVariant = cartReducer(createEmptyCart(), {
      item: variant("hex-bolt-m2x5"),
      quantity: 1,
      type: "add",
    });
    const secondVariant = cartReducer(firstVariant, {
      item: variant("hex-bolt-m2x8"),
      quantity: 1,
      type: "add",
    });

    expect(secondVariant.lines).toEqual([
      { ...variant("hex-bolt-m2x5"), quantity: 1 },
      { ...variant("hex-bolt-m2x8"), quantity: 1 },
    ]);
    expect(getCartItemCount(secondVariant)).toBe(2);
  });

  it("removes a line when its quantity is set to zero", () => {
    const cart = { lines: [{ ...screw, quantity: 2 }], version: 3 as const };

    expect(
      cartReducer(cart, {
        productId: screw.productId,
        quantity: 0,
        type: "set-quantity",
      }).lines,
    ).toEqual([]);
  });

  it("clears all lines after completing the local checkout", () => {
    const cart = { lines: [{ ...screw, quantity: 2 }], version: 3 as const };

    expect(cartReducer(cart, { type: "clear" })).toEqual(createEmptyCart());
  });

  it("calculates totals from the immutable item snapshots", () => {
    const cart = {
      lines: [
        { ...screw, quantity: 3 },
        { ...variant("rope", 4590), quantity: 2 },
      ],
      version: 3 as const,
    };

    expect(getCartSubtotal(cart)).toBe(13_050);
  });

  it("preserves decimal quantities for products sold by length", () => {
    const profile = {
      ...screw,
      minimumQuantity: 0.5,
      priceMinor: 1000,
      productId: "product-profile",
      stockCount: 3.5,
      unit: "m",
    };
    const halfMetre = cartReducer(createEmptyCart(), {
      item: profile,
      quantity: 0.5,
      type: "add",
    });
    const oneMetre = cartReducer(halfMetre, { item: profile, quantity: 0.5, type: "add" });

    expect(oneMetre.lines).toEqual([{ ...profile, quantity: 1 }]);
    expect(getCartItemCount(halfMetre)).toBe(1);
    expect(getCartSubtotal(halfMetre)).toBe(500);
  });

  it("rounds each decimal-quantity line to whole minor currency units", () => {
    const cart = {
      lines: [
        { ...screw, priceMinor: 101, quantity: 0.5 },
        { ...variant("second", 101), quantity: 0.5 },
      ],
      version: 3 as const,
    };
    expect(getCartSubtotal(cart)).toBe(102);
  });

  it("keeps cart quantities on the feed minimum and within available stock", () => {
    const profile = {
      ...screw,
      minimumQuantity: 0.5,
      stockCount: 3.68,
      unit: "m",
    };

    expect(normalizeOrderQuantity(profile, 0.7)).toBe(0.5);
    expect(normalizeOrderQuantity(profile, 2.8)).toBe(2.5);
    expect(normalizeOrderQuantity(profile, 20)).toBe(3.5);
    expect(getMaximumOrderQuantity(profile)).toBe(3.5);
  });

  it.each([0.07, 0.29, 0.58, 1.13, 0.000001])(
    "allows the exact decimal minimum %s when that amount is in stock",
    (minimumQuantity: number) => {
      const item = {
        ...screw,
        minimumQuantity,
        quantityStep: minimumQuantity,
        stockCount: minimumQuantity,
      };

      expect(getMaximumOrderQuantity(item)).toBe(minimumQuantity);
      expect(normalizeOrderQuantity(item, minimumQuantity)).toBe(minimumQuantity);
      expect(
        cartReducer(createEmptyCart(), { item, quantity: minimumQuantity, type: "add" }).lines,
      ).toEqual([{ ...item, quantity: minimumQuantity }]);
    },
  );

  it("does not round insufficient decimal stock up to the minimum", () => {
    const item = { ...screw, minimumQuantity: 0.29, quantityStep: 0.29, stockCount: 0.289999 };

    expect(getMaximumOrderQuantity(item)).toBe(0);
    expect(cartReducer(createEmptyCart(), { item, quantity: 0.29, type: "add" }).lines).toEqual([]);
  });

  it("returns an exact decimal multiple and keeps quantities within stock", () => {
    const item = { ...screw, minimumQuantity: 0.29, quantityStep: 0.29, stockCount: 0.87 };

    expect(getMaximumOrderQuantity(item)).toBe(0.87);
    expect(normalizeOrderQuantity(item, 0.87)).toBe(0.87);
    expect(getMaximumOrderQuantity({ ...item, stockCount: 0.869999 })).toBe(0.58);
  });

  it("does not increase a valid decimal minimum when more stock is available", () => {
    const item = { ...screw, minimumQuantity: 0.07, quantityStep: 0.07, stockCount: 0.14 };

    expect(normalizeOrderQuantity(item, 0.07)).toBe(0.07);
  });
});
