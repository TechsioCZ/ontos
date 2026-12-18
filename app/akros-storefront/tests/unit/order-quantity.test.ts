import {
  isOrderQuantityValid,
  orderQuantityRules,
} from "@app/merchandise-storefront-contracts/order-quantity";
import { describe, expect, it } from "vitest";

import {
  addPack,
  correctQuantity,
  hasQuantityRule,
  isValidQuantity,
  packBreakdown,
  quantityRule,
  stepQuantity,
} from "@/features/cart/order-quantity";

// The three STABLE cards the owner named: by 10 (pack 500), by 10 with little stock (pack 200), by 1 (pack 500).
const by10 = quantityRule({
  minimumQuantity: 10,
  packageQuantity: 500,
  quantityStep: 10,
  stockCount: 2707,
  unit: "ks",
});
const by10Low = quantityRule({
  minimumQuantity: 10,
  packageQuantity: 200,
  quantityStep: 10,
  stockCount: 138,
  unit: "ks",
});
const by1 = quantityRule({
  minimumQuantity: 1,
  packageQuantity: 500,
  quantityStep: 1,
  stockCount: 689,
  unit: "ks",
});
const metres = quantityRule({
  minimumQuantity: 0.5,
  quantityStep: 0.5,
  stockCount: 3.68,
  unit: "m",
});

describe("the shared order quantity rule", () => {
  it("reads the minimum, multiple, stock maximum and a usable pack", () => {
    expect(by10).toMatchObject({
      maximum: 2700,
      minimum: 10,
      multiple: 10,
      pack: 500,
      stock: 2707,
    });
    expect(by10Low).toMatchObject({ maximum: 130, minimum: 10, pack: 200 });
    expect(by1).toMatchObject({ maximum: 689, minimum: 1, multiple: 1, pack: 500 });
    expect(metres).toMatchObject({ fractionDigits: 1, maximum: 3.5, minimum: 0.5, multiple: 0.5 });
    expect(metres.pack).toBeUndefined();
    // A pack that is no multiple of the order multiple is never offered: its packs would be refused.
    expect(
      quantityRule({
        minimumQuantity: 10,
        packageQuantity: 25,
        quantityStep: 10,
        stockCount: 99,
        unit: "ks",
      }).pack,
    ).toBeUndefined();
    // Legacy whole packs: the pack is the multiple, so plus already adds a pack.
    expect(
      quantityRule({
        minimumQuantity: 200,
        packageQuantity: 200,
        quantityStep: 200,
        stockCount: 450,
        unit: "ks",
      }),
    ).toMatchObject({ maximum: 400, minimum: 200, multiple: 200 });
  });

  it("shows a hint only for a real rule", () => {
    expect(hasQuantityRule(by10)).toBe(true);
    expect(hasQuantityRule(by1)).toBe(false);
    expect(
      hasQuantityRule(
        quantityRule({ minimumQuantity: 20, quantityStep: 10, stockCount: 99, unit: "ks" }),
      ),
    ).toBe(true);
  });

  it.each([
    { expected: { quantity: 10, reason: "minimum" }, typed: 2 },
    { expected: { quantity: 10, reason: "minimum" }, typed: 0 },
    { expected: { quantity: 10, reason: "minimum" }, typed: Number.NaN },
    { expected: { quantity: 20, reason: "multiple" }, typed: 15 },
    { expected: { quantity: 1240, reason: "multiple" }, typed: 1234 },
    { expected: { quantity: 2700, reason: "stock" }, typed: 5000 },
    { expected: { quantity: 30, reason: null }, typed: 30 },
  ])("corrects a typed $typed upward to the nearest valid quantity", ({ expected, typed }) => {
    expect(correctQuantity(by10, typed)).toEqual(expected);
  });

  it("clamps above the stock to the highest valid quantity, not to the raw stock", () => {
    expect(correctQuantity(by10Low, 1234)).toEqual({ quantity: 130, reason: "stock" });
    expect(correctQuantity(by1, 1234)).toEqual({ quantity: 689, reason: "stock" });
  });

  it("keeps decimals where the unit's multiple has them", () => {
    expect(correctQuantity(metres, 0.7)).toEqual({ quantity: 1, reason: "multiple" });
    expect(correctQuantity(metres, 2.5)).toEqual({ quantity: 2.5, reason: null });
    expect(correctQuantity(metres, 9)).toEqual({ quantity: 3.5, reason: "stock" });
    const tenths = quantityRule({
      minimumQuantity: 0.29,
      quantityStep: 0.29,
      stockCount: 0.87,
      unit: "m",
    });
    expect(tenths).toMatchObject({ maximum: 0.87 });
    expect(correctQuantity(tenths, 0.3)).toEqual({ quantity: 0.58, reason: "multiple" });
  });

  it("steps from any quantity, even an off-rule one, onto valid quantities", () => {
    expect(stepQuantity(by10, 10, 1)).toBe(20);
    expect(stepQuantity(by10, 20, -1)).toBe(10);
    expect(stepQuantity(by10, 10, -1)).toBe(10);
    // An old cart line of 2 pieces: plus goes to the first valid quantity, not to 12.
    expect(stepQuantity(by10, 2, 1)).toBe(10);
    expect(stepQuantity(by10, 15, 1)).toBe(20);
    expect(stepQuantity(by10, 15, -1)).toBe(10);
    expect(stepQuantity(by10Low, 130, 1)).toBe(130);
    expect(stepQuantity(metres, 1, 1)).toBe(1.5);
  });

  it("adds whole packs: the first replaces the untouched minimum, later ones add up", () => {
    expect(addPack(by10, 10, true)).toBe(500);
    expect(addPack(by10, 10, false)).toBe(510);
    expect(addPack(by10, 520, false)).toBe(1020);
    expect(addPack(by10, 2500, false)).toBeUndefined();
    expect(addPack(by10Low, 10, true)).toBeUndefined();
    expect(addPack(by1, 1, true)).toBe(500);
    expect(addPack(by1, 20, false)).toBe(520);
    expect(addPack(by1, 200, false)).toBeUndefined();
  });

  it("breaks a quantity into whole packs and loose pieces", () => {
    expect(packBreakdown(by10, 490)).toBeUndefined();
    expect(packBreakdown(by10, 500)).toEqual({ loose: 0, packs: 1 });
    expect(packBreakdown(by10, 1020)).toEqual({ loose: 20, packs: 2 });
    expect(packBreakdown(by1, 501)).toEqual({ loose: 1, packs: 1 });
  });

  it("produces only quantities the owner accepts", () => {
    const owner = orderQuantityRules({
      minimumQuantity: 10,
      orderQuantityMode: "MINIMUM_MULTIPLE",
      stockOnHand: 2707,
    });
    for (const typed of [Number.NaN, -5, 0, 2, 9, 10, 15, 499, 501, 1234, 2701, 9999]) {
      const { quantity } = correctQuantity(by10, typed);
      expect(isValidQuantity(by10, quantity)).toBe(true);
      expect(isOrderQuantityValid(quantity, owner)).toBe(true);
      expect(isOrderQuantityValid(stepQuantity(by10, typed, 1), owner)).toBe(true);
      expect(isOrderQuantityValid(stepQuantity(by10, typed, -1), owner)).toBe(true);
      const pack = addPack(by10, quantity, false) ?? quantity;
      expect(isOrderQuantityValid(pack, owner)).toBe(true);
    }
    expect(isValidQuantity(by10, 2)).toBe(false);
    expect(isValidQuantity(by10, 15)).toBe(false);
    expect(isValidQuantity(by10, 2710)).toBe(false);
  });

  it("has nothing to order when the stock holds less than the minimum", () => {
    const short = quantityRule({
      minimumQuantity: 10,
      quantityStep: 10,
      stockCount: 6,
      unit: "ks",
    });
    expect(short.maximum).toBe(0);
    expect(isValidQuantity(short, 10)).toBe(false);
  });
});
