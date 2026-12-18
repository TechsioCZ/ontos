import { describe, expect, it } from "vitest";
import { addCartItems, cartReducer, createEmptyCart } from "@/features/cart/cart-state";
import type { CartLine } from "@/features/cart/cart-state";

const line: CartLine = {
  imageAlt: "Screw",
  imageSrc: "/screw.png",
  minimumQuantity: 10,
  name: "Screw",
  priceMinor: 200,
  productId: "p",
  quantity: 20,
  sku: "SKU",
  slug: "screw",
  stockCount: 100,
  unit: "ks",
  variantId: "v",
};

describe("batch additions into an existing cart (reorder)", () => {
  it("preserves unrelated items and merges matching variants using current prices", () => {
    const other = { ...line, quantity: 10, variantId: "other" };
    const original = {
      lines: [{ ...line, priceMinor: 100, quantity: 10 }, other],
      version: 3 as const,
    };
    const result = addCartItems(original, [line]);
    expect(result.cart.lines).toEqual([{ ...line, quantity: 30 }, other]);
    expect(result.addedLines).toBe(1);
    expect(result.notices).toEqual([]);
    expect(original.lines[0].priceMinor).toBe(100);
    expect(cartReducer(original, { items: [line], type: "reorder" })).toEqual(result.cart);
  });

  it("limits additions to stock and reports unavailable or adjusted quantities", () => {
    const result = addCartItems(createEmptyCart(), [
      { ...line, quantity: 100, stockCount: 30 },
      { ...line, sku: "OUT", stockCount: 0, variantId: "out" },
      { ...line, priceMinor: 0, sku: "FREE", variantId: "free" },
    ]);
    expect(result.cart.lines).toEqual([{ ...line, quantity: 30, stockCount: 30 }]);
    expect(result.addedLines).toBe(1);
    expect(result.notices).toEqual([
      { added: 30, kind: "limited", requested: 100, sku: "SKU", unit: "ks" },
      { added: 0, kind: "limited", requested: 20, sku: "OUT", unit: "ks" },
      { added: 0, kind: "unorderable", requested: 20, sku: "FREE", unit: "ks" },
    ]);
  });

  it("never reduces or removes existing quantities when stock has fallen", () => {
    const cart = { lines: [{ ...line, quantity: 50 }], version: 3 as const };
    const result = addCartItems(cart, [{ ...line, stockCount: 30 }]);
    expect(result.cart.lines[0].quantity).toBe(50);
    expect(result.addedLines).toBe(0);
    expect(result.notices).toHaveLength(1);
  });

  it("handles decimal sales units without multiplying package quantities", () => {
    const result = addCartItems(createEmptyCart(), [
      { ...line, minimumQuantity: 0.5, quantity: 2.5, stockCount: 3.5, unit: "m" },
    ]);
    expect(result.cart.lines[0].quantity).toBe(2.5);
  });

  it("ignores floating point noise and corrects a request up to a new minimum with a notice", () => {
    const decimal = { ...line, minimumQuantity: 0.1, quantity: 0.3, stockCount: 10, unit: "m" };
    const result = addCartItems({ lines: [decimal], version: 3 }, [{ ...decimal, quantity: 0.6 }]);
    expect(result.cart.lines[0]).toMatchObject({ quantity: 0.9, unit: "m" });
    expect(result.notices).toEqual([]);
    const belowMinimum = addCartItems(createEmptyCart(), [{ ...line, quantity: 5 }]);
    expect(belowMinimum.cart.lines).toEqual([{ ...line, quantity: 10 }]);
    expect(belowMinimum.notices).toEqual([
      expect.objectContaining({ added: 10, kind: "limited", requested: 5 }),
    ]);
  });
});
