import { describe, expect, it } from "vitest";

import {
  type CartItemSnapshot,
  cartReducer,
  createEmptyCart,
  getCartItemCount,
  getMaximumOrderQuantity,
  getCartSubtotal,
  normalizeOrderQuantity,
} from "@/features/cart/cart-state";

const screw: CartItemSnapshot = {
  productId: "product-screw",
  slug: "screw",
  name: "Screw",
  sku: "SKU-1",
  imageSrc: "/screw.png",
  imageAlt: "Screw",
  unit: "ks",
  minimumQuantity: 1,
  stockCount: 100,
  priceMinor: 1_290,
};

const variant = (id: string, priceMinor = 194): CartItemSnapshot => ({
  ...screw,
  productId: "product-hex-bolt",
  variantId: id,
  variantLabel: id,
  priceMinor,
});

describe("local demo cart", () => {
  it("adds a new product and merges subsequent quantities", () => {
    const once = cartReducer(createEmptyCart(), { type: "add", item: screw, quantity: 1 });
    const three = cartReducer(once, { type: "add", item: screw, quantity: 2 });

    expect(three.lines).toEqual([{ ...screw, quantity: 3 }]);
    expect(getCartItemCount(three)).toBe(1);
  });

  it("keeps separately selected product variants as distinct cart lines", () => {
    const firstVariant = cartReducer(createEmptyCart(), {
      type: "add",
      item: variant("hex-bolt-m2x5"),
      quantity: 1,
    });
    const secondVariant = cartReducer(firstVariant, {
      type: "add",
      item: variant("hex-bolt-m2x8"),
      quantity: 1,
    });

    expect(secondVariant.lines).toEqual([
      { ...variant("hex-bolt-m2x5"), quantity: 1 },
      { ...variant("hex-bolt-m2x8"), quantity: 1 },
    ]);
    expect(getCartItemCount(secondVariant)).toBe(2);
  });

  it("removes a line when its quantity is set to zero", () => {
    const cart = { version: 3 as const, lines: [{ ...screw, quantity: 2 }] };

    expect(
      cartReducer(cart, {
        type: "set-quantity",
        productId: screw.productId,
        quantity: 0,
      }).lines,
    ).toEqual([]);
  });

  it("clears all lines after completing the local checkout", () => {
    const cart = { version: 3 as const, lines: [{ ...screw, quantity: 2 }] };

    expect(cartReducer(cart, { type: "clear" })).toEqual(createEmptyCart());
  });

  it("calculates totals from the immutable item snapshots", () => {
    const cart = {
      version: 3 as const,
      lines: [
        { ...screw, quantity: 3 },
        { ...variant("rope", 4_590), quantity: 2 },
      ],
    };

    expect(getCartSubtotal(cart)).toBe(13_050);
  });

  it("preserves decimal quantities for products sold by length", () => {
    const profile = {
      ...screw,
      productId: "product-profile",
      unit: "m",
      minimumQuantity: 0.5,
      stockCount: 3.5,
      priceMinor: 1_000,
    };
    const halfMetre = cartReducer(createEmptyCart(), {
      type: "add",
      item: profile,
      quantity: 0.5,
    });
    const oneMetre = cartReducer(halfMetre, { type: "add", item: profile, quantity: 0.5 });

    expect(oneMetre.lines).toEqual([{ ...profile, quantity: 1 }]);
    expect(getCartItemCount(halfMetre)).toBe(1);
    expect(getCartSubtotal(halfMetre)).toBe(500);
  });

  it("rounds each decimal-quantity line to whole minor currency units", () => {
    const cart = {
      version: 3 as const,
      lines: [
        { ...screw, priceMinor: 101, quantity: 0.5 },
        { ...variant("second", 101), quantity: 0.5 },
      ],
    };
    expect(getCartSubtotal(cart)).toBe(102);
  });

  it("keeps cart quantities on the feed minimum and within available stock", () => {
    const profile = {
      ...screw,
      unit: "m",
      minimumQuantity: 0.5,
      stockCount: 3.68,
    };

    expect(normalizeOrderQuantity(profile, 0.7)).toBe(0.5);
    expect(normalizeOrderQuantity(profile, 2.8)).toBe(2.5);
    expect(normalizeOrderQuantity(profile, 20)).toBe(3.5);
    expect(getMaximumOrderQuantity(profile)).toBe(3.5);
  });

  it.each([0.07, 0.29, 0.58, 1.13, 0.000001])(
    "allows the exact decimal minimum %s when that amount is in stock",
    (minimumQuantity) => {
      const item = {
        ...screw,
        minimumQuantity,
        quantityStep: minimumQuantity,
        stockCount: minimumQuantity,
      };

      expect(getMaximumOrderQuantity(item)).toBe(minimumQuantity);
      expect(normalizeOrderQuantity(item, minimumQuantity)).toBe(minimumQuantity);
      expect(
        cartReducer(createEmptyCart(), { type: "add", item, quantity: minimumQuantity }).lines,
      ).toEqual([{ ...item, quantity: minimumQuantity }]);
    },
  );

  it("does not round insufficient decimal stock up to the minimum", () => {
    const item = { ...screw, minimumQuantity: 0.29, quantityStep: 0.29, stockCount: 0.289999 };

    expect(getMaximumOrderQuantity(item)).toBe(0);
    expect(cartReducer(createEmptyCart(), { type: "add", item, quantity: 0.29 }).lines).toEqual([]);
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
