import {
  firstOrderableQuantity,
  isOrderQuantityValid,
  orderQuantityRules,
} from "@app/merchandise-storefront-contracts/order-quantity";
import { describe, it, expect } from "@rstest/core";
import { purchaseConstraints } from "@/ontos/purchase-constraints";
import {
  cartReducer,
  createEmptyCart,
  getMaximumOrderQuantity,
  getPackageQuantityConstraints,
  normalizeOrderQuantity,
  stockSplit,
  typedOrderQuantity,
} from "@/features/cart/cart-state";
import { parseStoredCart } from "@/features/cart/cart-storage";
import { projectProducts } from "@/ontos/catalog-projection";

const item = {
  imageAlt: "",
  imageSrc: "",
  name: "Material",
  priceMinor: 121,
  productId: "p",
  sku: "P",
  slug: "p",
  unit: "ks",
};

describe("AKROS order increments", () => {
  it("projects minimum, zero-based step and pack as three independent constraints", () => {
    const page = projectProducts({
      products: [
        {
          active: true,
          availability: "IN_STOCK",
          currentPriceMinor: 100,
          grossPriceMinor: 121,
          id: "p",
          minimumQuantity: 30,
          name: "Screw",
          orderQuantityMode: "MINIMUM_MULTIPLE",
          packageQuantity: 500,
          slug: "p",
          sourceOrderMultiple: 20,
          stockOnHand: 80,
          unit: "ks",
        },
      ],
    });
    expect(page.products[0]).toMatchObject({
      minimumQuantity: 40,
      packageQuantity: 500,
      quantityStep: 20,
    });
    expect(purchaseConstraints(100, 500, "MINIMUM_MULTIPLE", 1)).toEqual({
      minimumQuantity: 100,
      quantityStep: 1,
    });
    expect(stockSplit({ quantity: 100, stockCount: 95.5 })).toEqual({
      available: 95.5,
      backordered: 4.5,
    });
    expect(
      typedOrderQuantity(
        { ...item, minimumQuantity: 1, stockCount: 0, unit: "m" },
        1.0000001,
        true,
      ),
    ).toBeUndefined();
  });
  it("splits only the excess after rounding a decimal order to its step", () => {
    const wire = { ...item, minimumQuantity: 0.1, quantityStep: 0.1, stockCount: 0.3, unit: "m" };
    for (const [input, excess] of [
      [0.3, 0],
      [0.31, 0.1],
    ] as const) {
      const quantity = typedOrderQuantity(wire, input, true);
      expect(quantity).toBe(excess === 0 ? 0.3 : 0.4);
      expect(stockSplit({ quantity: Number(quantity), stockCount: wire.stockCount })).toEqual({
        available: 0.3,
        backordered: excess,
      });
    }
  });

  it("keeps loose stock and physical packages independent for AKROS backorders", () => {
    const live = { ...item, minimumQuantity: 100, quantityStep: 1, stockCount: 80 };
    expect(typedOrderQuantity(live, 1, true)).toBe(100);
    expect(typedOrderQuantity(live, 100.5, true)).toBeUndefined();
    expect(typedOrderQuantity(live, 1_000_001, true)).toBeUndefined();
    const chain = { ...live, minimumQuantity: 0.5, quantityStep: 0.5, stockCount: 95.5, unit: "m" };
    expect(getPackageQuantityConstraints(chain, 100, true)).toEqual({
      max: 10_000,
      min: 1,
      step: 1,
    });
    expect(typedOrderQuantity(chain, 99.9, true)).toBe(100);
    const first = cartReducer(createEmptyCart(), { item: live, quantity: 250, type: "add" }, true);
    const second = cartReducer(first, { item: live, quantity: 250, type: "add" }, true);
    expect(second.lines).toEqual([{ ...live, quantity: 500 }]);
    expect(parseStoredCart(JSON.stringify(second), true)).toEqual(second);
  });
  it("keeps shortages local to each SKU through merges, replenishment and a stock decrease", () => {
    const a = { ...item, minimumQuantity: 1, quantityStep: 1, stockCount: 400, variantId: "a" };
    const b = { ...a, sku: "B", stockCount: 1000, variantId: "b" };
    const first = cartReducer(createEmptyCart(), { item: a, quantity: 250, type: "add" }, true);
    const second = cartReducer(first, { item: b, quantity: 40, type: "add" }, true);
    const combined = cartReducer(second, { item: a, quantity: 250, type: "add" }, true);
    expect(combined.lines.map(stockSplit)).toEqual([
      { available: 400, backordered: 100 },
      { available: 40, backordered: 0 },
    ]);
    expect(stockSplit({ ...combined.lines[0], stockCount: 500 })).toEqual({
      available: 500,
      backordered: 0,
    });
    expect(stockSplit({ ...combined.lines[0], stockCount: 0 })).toEqual({
      available: 0,
      backordered: 500,
    });
    const large = cartReducer(
      createEmptyCart(),
      { item: { ...a, stockCount: 1480 }, quantity: 1481, type: "add" },
      true,
    );
    expect(large.lines[0].quantity).toBe(1481);
    expect(stockSplit(large.lines[0])).toEqual({ available: 1480, backordered: 1 });
  });
  it.each([
    { expected: { max: 1, min: 1, step: 1 }, minimum: 10, pack: 200, stock: 280 },
    { expected: { max: 8, min: 2, step: 2 }, minimum: 500, pack: 250, stock: 2000 },
    { expected: { max: 6, min: 3, step: 3 }, minimum: 4.5, pack: 30, stock: 200 },
    { expected: { max: 0, min: 3, step: 3 }, minimum: 4.5, pack: 30, stock: 45 },
    { expected: { max: 40, min: 10, step: 10 }, minimum: 10, pack: 1, stock: 42 },
    { expected: { max: 9, min: 3, step: 3 }, minimum: 0.3, pack: 0.2, stock: 2 },
  ])("offers only compatible whole-package counts: %j", ({ expected, minimum, pack, stock }) => {
    const live = { ...item, stockCount: stock, ...purchaseConstraints(minimum) };
    const constraints = getPackageQuantityConstraints(live, pack);
    expect(constraints).toEqual(expected);
    for (let boxes = constraints.min; boxes <= constraints.max; boxes += constraints.step) {
      const units = Math.round(boxes * pack * 1e6) / 1e6;
      expect(normalizeOrderQuantity(live, units)).toBe(units);
    }
  });
  it("separates packaging on products without variants", () => {
    const page = projectProducts({
      products: [
        {
          active: true,
          availability: "IN_STOCK",
          currentPriceMinor: 100,
          grossPriceMinor: 121,
          id: "p",
          minimumQuantity: 0.5,
          name: "Cable",
          orderQuantityMode: "MINIMUM_MULTIPLE",
          packageQuantity: 2,
          slug: "p",
          stockOnHand: 20,
          unit: "m",
          variantSummary: { count: 0, minGrossPriceMinor: null, stockOnHand: 0, units: [] },
        },
      ],
    });
    expect(page.products[0]).toMatchObject({
      minimumQuantity: 0.5,
      packageQuantity: 2,
      quantityStep: 0.5,
    });
  });
  it("preserves source packaging separately when projecting a smaller sale increment", () => {
    const page = projectProducts({
      products: [
        {
          active: true,
          id: "p",
          name: "Screw",
          slug: "screw",
          variantRecords: [
            {
              active: true,
              availability: "IN_STOCK",
              grossPriceMinor: 121,
              id: "v",
              minimumQuantity: 50,
              name: "Screw",
              orderQuantityMode: "MINIMUM_MULTIPLE",
              packageQuantity: 500,
              priceMinor: 100,
              sku: "V",
              stockOnHand: 200,
              unit: "ks",
            },
          ],
          variantSummary: { count: 1, minGrossPriceMinor: 121, stockOnHand: 200, units: ["ks"] },
        },
      ],
      revision: 1,
    });
    expect(page.products[0].detail.variants[0]).toMatchObject({
      minimumQuantity: 50,
      packageQuantity: 500,
      quantityStep: 50,
      stockCount: 200,
    });
  });
  it.each([
    { maximum: 24, minimum: 6, stock: 29 },
    { maximum: 280, minimum: 10, stock: 280 },
    { maximum: 200, minimum: 100, stock: 250 },
    { maximum: 143.5, minimum: 0.5, stock: 143.9 },
  ])(
    "an unpackaged source minimum stays the order increment: %j",
    ({ maximum, minimum, stock }) => {
      const live = { ...item, stockCount: stock, ...purchaseConstraints(minimum) };
      expect(live.quantityStep).toBe(minimum);
      expect(getMaximumOrderQuantity(live)).toBe(maximum);
      expect(normalizeOrderQuantity(live, minimum * 2)).toBe(minimum * 2);
    },
  );
  it("normalizes off-step cart requests to a valid order increment", () => {
    const live = { ...item, stockCount: 29, ...purchaseConstraints(6) };
    expect(normalizeOrderQuantity(live, 15)).toBe(12);
    expect(normalizeOrderQuantity(live, 2)).toBe(6);
    expect(normalizeOrderQuantity(live, 30)).toBe(24);
  });
  it("rounds positive typed amounts from zero, separately from batch additions", () => {
    const live = { ...item, minimumQuantity: 50, quantityStep: 50, stockCount: 200 };
    expect([1, 49, 50, 51, 100, 101].map((n) => typedOrderQuantity(live, n))).toEqual([
      50, 50, 50, 100, 100, 150,
    ]);
    const uneven = { ...live, minimumQuantity: 30, quantityStep: 20 };
    expect([30, 31, 40, 41].map((n) => typedOrderQuantity(uneven, n))).toEqual([40, 40, 40, 60]);
    expect(typedOrderQuantity({ ...uneven, stockCount: 35 }, 30)).toBeUndefined();
    const metres = { ...live, minimumQuantity: 0.01, quantityStep: 0.01, unit: "m" };
    expect(typedOrderQuantity(metres, 0.29)).toBeCloseTo(0.29, 6);
    expect(typedOrderQuantity(metres, 0.290001)).toBeCloseTo(0.3, 6);
  });
  it("blocks stock below the first order", () => {
    expect(getMaximumOrderQuantity({ ...item, stockCount: 5, ...purchaseConstraints(6) })).toBe(0);
    // 6 ks held, packages of 10: nothing can be ordered.
    expect(getMaximumOrderQuantity({ ...item, stockCount: 6, ...purchaseConstraints(1, 10) })).toBe(
      0,
    );
    // 10 ks held, minimum 10 in packages of 200.
    expect(
      getMaximumOrderQuantity({ ...item, stockCount: 10, ...purchaseConstraints(10, 200) }),
    ).toBe(0);
  });
});

const projectedVariant = (minimumQuantity: number, packageQuantity: number, stockOnHand: number) =>
  projectProducts({
    products: [
      {
        active: true,
        id: "p",
        name: "Screw",
        slug: "screw",
        variantRecords: [
          {
            active: true,
            availability: "IN_STOCK",
            grossPriceMinor: 121,
            id: "v",
            minimumQuantity,
            name: "Screw",
            packageQuantity,
            priceMinor: 100,
            sku: "V",
            stockOnHand,
            unit: "ks",
          },
        ],
        variantSummary: { count: 1, minGrossPriceMinor: 121, stockOnHand, units: ["ks"] },
      },
    ],
    revision: 1,
  }).products[0];

describe("AKROS order quantities follow the owner's order rule", () => {
  it.each([
    // 10835300: sold from 1 ks in packages of 10; 26 in stock sells 10 or 20.
    { first: 10, maximum: 20, minimum: 1, pack: 10, stock: 26 },
    // 10799700030030: minimum 10 ks, packages of 200; 450 in stock sells 200 or 400.
    { first: 200, maximum: 400, minimum: 10, pack: 200, stock: 450 },
    // A minimum that is no whole number of packages rounds up to the next package.
    { first: 100, maximum: 100, minimum: 75, pack: 50, stock: 149 },
    { first: 400, maximum: 1000, minimum: 400, pack: 200, stock: 1000 },
    { first: 1.5, maximum: 6, minimum: 0.5, pack: 1.5, stock: 7 },
  ])(
    "sells $minimum ks in packages of $pack from its first whole package: %j",
    ({ first, maximum, minimum, pack, stock }) => {
      const projected = projectedVariant(minimum, pack, stock);
      const [variant] = projected.detail.variants;
      expect(variant).toMatchObject({
        minimumQuantity: first,
        packageQuantity: pack,
        quantityStep: pack,
        stockCount: stock,
      });
      // The product-level control of a single-variant product reads the same rule.
      expect(projected).toMatchObject({ minimumQuantity: first, quantityStep: pack });
      expect(first).toBe(
        firstOrderableQuantity({ minimumQuantity: minimum, packageQuantity: pack }),
      );
      const live = { ...item, stockCount: stock, ...purchaseConstraints(minimum, pack) };
      expect(getMaximumOrderQuantity(live)).toBe(maximum);
      // Every quantity the controls can compose is one the owner accepts, and nothing beyond it.
      const owner = orderQuantityRules({
        minimumQuantity: minimum,
        packageQuantity: pack,
        stockOnHand: stock,
      });
      for (
        let quantity = first;
        quantity <= maximum;
        quantity = Number((quantity + pack).toFixed(6))
      ) {
        expect(isOrderQuantityValid(quantity, owner)).toBe(true);
      }
      expect(normalizeOrderQuantity(live, 1)).toBe(first);
      expect(normalizeOrderQuantity(live, first + pack / 2)).toBe(first);
      expect(normalizeOrderQuantity(live, maximum + pack)).toBe(maximum);
      const cart = cartReducer(createEmptyCart(), { item: live, quantity: first, type: "add" });
      expect(cart.lines[0]?.quantity).toBe(first);
      expect(parseStoredCart(JSON.stringify(cart))).toEqual(cart);
    },
  );
  it("keeps the rule when a quote or reorder refreshes an already projected line", () => {
    const projected = purchaseConstraints(1, 10);
    expect(purchaseConstraints(projected.minimumQuantity, 10)).toEqual(projected);
  });
});
