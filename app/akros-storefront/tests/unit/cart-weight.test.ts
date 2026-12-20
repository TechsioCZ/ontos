import { describe, expect, it } from "@rstest/core";
import { getCartWeight } from "@/lib/cart-weight";
import { parseStoredCart } from "@/features/cart/cart-storage";
import type { CartLine } from "@/features/cart/cart-state";

const line: CartLine = {
  imageAlt: "V",
  imageSrc: "/p.png",
  minimumQuantity: 1,
  name: "V",
  priceMinor: 100,
  productId: "p",
  quantity: 400,
  sku: "S",
  slug: "p",
  stockCount: 1000,
  unit: "ks",
  unitWeightKg: 0.0034,
  variantId: "v",
};

// Weights come from the line (`unitWeightKg`, refreshed by the OntOS cart quote); see ontos-quote.test.ts.
describe("cart weight from sales-unit data", () => {
  it("counts base quantities once, including multiple packages and decimal sales units", () => {
    const result = getCartWeight({
      lines: [line, { ...line, quantity: 2.5, unit: "m", unitWeightKg: 1.2 }],
      version: 3,
    });
    expect(result.complete).toBe(true);
    expect(result.knownKg).toBeCloseTo(4.36);
  });

  it("reports incomplete totals instead of interpreting unknown, zero or invalid weights as zero", () => {
    for (const weight of [undefined, 0, -1, Number.NaN, Infinity]) {
      const result = getCartWeight({
        lines: [line, { ...line, unitWeightKg: weight }],
        version: 3,
      });
      expect(result).toEqual({ complete: false, knownKg: 1.3599999999999999, missingLines: 1 });
    }
  });

  it("does not show numeric overflow as a complete weight", () => {
    const huge = { ...line, quantity: 1, unitWeightKg: Number.MAX_VALUE };
    expect(getCartWeight({ lines: [huge, { ...huge, variantId: "w" }], version: 3 })).toEqual({
      complete: false,
      knownKg: 0,
      missingLines: 2,
    });
  });

  it("updates with quantity/removal and leaves old lines without a weight unknown", () => {
    expect(getCartWeight({ lines: [{ ...line, quantity: 100 }], version: 3 }).knownKg).toBeCloseTo(
      0.34,
    );
    expect(getCartWeight({ lines: [], version: 3 })).toEqual({
      complete: true,
      knownKg: 0,
      missingLines: 0,
    });
    const { unitWeightKg: _unused, ...oldLine } = line;
    expect(getCartWeight({ lines: [oldLine], version: 3 }).complete).toBe(false);
  });

  it("preserves verified weights through storage and accepts old carts without one", () => {
    expect(
      parseStoredCart(JSON.stringify({ lines: [line], version: 3 })).lines[0].unitWeightKg,
    ).toBe(line.unitWeightKg);
    expect(
      parseStoredCart(JSON.stringify({ lines: [{ ...line, unitWeightKg: -1 }], version: 3 }))
        .lines[0].unitWeightKg,
    ).toBeUndefined();
  });
});
