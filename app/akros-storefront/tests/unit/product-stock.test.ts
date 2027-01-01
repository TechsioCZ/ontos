import { describe, expect, it } from "@rstest/core";

import { cartReducer, createEmptyCart, stockSplit } from "@/features/cart/cart-state";
import { cs } from "@/i18n/cs";
import {
  getProductStockStatus,
  itemStockLabel,
  productStockTone,
  showsWarehouseDetails,
} from "@/lib/product-stock";
import { createCatalog } from "@/ontos/catalog-model";
import { projectProducts, purchaseProductOf, purchaseVariantOf } from "@/ontos/catalog-projection";
import { cartPurchaseTerms } from "@/ontos/purchase-constraints";

describe("getProductStockStatus", () => {
  it("follows the owner: stock held below one package is named and never sold", () => {
    const belowPackage = { firstOrderableQuantity: 10, stockOnHand: 6 };
    expect(getProductStockStatus({ stockCount: 10 })).toBe("in-stock");
    expect(getProductStockStatus({ stockCount: 0 })).toBe("out-of-stock");
    expect(getProductStockStatus({ belowPackage, stockCount: 0 })).toBe("below-package");
    expect(getProductStockStatus({ availabilityUnknown: true, belowPackage, stockCount: 0 })).toBe(
      "unknown",
    );
  });
});

/** The owner's verdict (Merchandise `availabilityOf`) as the storefront projects it. */
interface StockUnitFixture {
  availability: string;
  minimumQuantity: number;
  packageQuantity?: number;
  stockOnHand: number;
  unit: string;
}
const unit = (availability: string, stockOnHand: number, packageQuantity?: number) => {
  const record: StockUnitFixture = {
    availability,
    minimumQuantity: 1,
    stockOnHand,
    unit: "ks",
  };
  if (packageQuantity !== undefined) {
    record.packageQuantity = packageQuantity;
  }
  return record;
};
const firstProduct = (input: Parameters<typeof projectProducts>[0]) => {
  const [product] = projectProducts(input).products;
  if (product === undefined) {
    throw new Error("Expected the stock fixture to project a product");
  }
  return product;
};
const simple = (record: ReturnType<typeof unit> & { stockTracked?: boolean }) =>
  firstProduct({
    products: [
      {
        currency: "CZK",
        currentPriceMinor: 4959,
        grossPriceMinor: 6000,
        id: "p",
        name: "Destičky",
        slug: "desticky",
        variantSummary: { count: 0, minGrossPriceMinor: null, stockOnHand: 0, units: [] },
        ...record,
      },
    ],
  });
const variant = (id: string, record: ReturnType<typeof unit>) => ({
  active: true,
  grossPriceMinor: 6000,
  id,
  priceMinor: 4959,
  sku: id.toUpperCase(),
  ...record,
});
const group = (availability: string, ...variants: ReturnType<typeof variant>[]) =>
  firstProduct({
    products: [
      {
        availability,
        currency: "CZK",
        id: "g",
        name: "Skupina",
        slug: "skupina",
        unit: "ks",
        variantRecords: variants,
        variantSummary: {
          count: variants.length,
          minGrossPriceMinor: 6000,
          stockOnHand: variants.reduce((sum, { stockOnHand }) => sum + stockOnHand, 0),
          units: [...new Set(variants.map((row) => row.unit))],
        },
      },
    ],
  });
const shown = (item: Parameters<typeof getProductStockStatus>[0] & { unit: string }) => {
  const status = getProductStockStatus(item);
  return {
    status,
    tone: productStockTone(status),
  };
};

describe("AKROS physical stock", () => {
  const business = { brand: "akros", business: true, formatLocale: "cs-CZ" } as const;

  it("shows warehouse details and exact balances only to AKROS B2B", () => {
    expect(showsWarehouseDetails({ brand: "akros", business: false })).toBe(false);
    expect(showsWarehouseDetails({ brand: "akros", business: true })).toBe(true);
    expect(showsWarehouseDetails({ brand: "sroubshop", business: false })).toBe(true);
    expect(showsWarehouseDetails()).toBe(true);
  });

  it("shows one balance per SKU and never describes a mixed-unit listing as a quantity", () => {
    // AKROS-SKLAD-1 arrives already summed: 001/011/006 hold 400/100/0, then 400/100/1.
    for (const [balance, missing] of [
      [500, 1],
      [501, 0],
    ] as const) {
      const product = group(
        "IN_STOCK",
        variant("a", unit("IN_STOCK", 400)),
        variant("b", unit("IN_STOCK", balance)),
        variant("c", { ...unit("IN_STOCK", 1.5), unit: "m" }),
      );
      const summary = createCatalog(
        { homepageFeaturedProductIds: [], products: [product] },
        { categories: [] },
      ).toProductSummary(product);
      expect(summary.stock).toEqual({ kind: "variants", status: "in-stock" });
      const variants = product.detail.variants.map(purchaseVariantOf);
      expect(variants.map((row) => itemStockLabel(cs, row, business))).toEqual([
        "Skladem 400 ks",
        `Skladem ${balance} ks`,
        "Skladem 1,5 m",
      ]);
      expect(itemStockLabel(cs, variants[1], { ...business, business: false })).toBe("Skladem");
      expect(stockSplit({ ...cartPurchaseTerms(variants[1], true), quantity: 501 })).toEqual({
        available: balance,
        backordered: missing,
      });
    }
  });

  it.each([
    { available: 0, backordered: 100, quantity: 100, unit: "ks" },
    { available: 0.99, backordered: 0.01, quantity: 1, unit: "m" },
  ])("keeps the full requested quantity with $available $unit on hand", (sample) => {
    const product = purchaseProductOf(
      simple({ ...unit("OUT_OF_STOCK", sample.available), unit: sample.unit }),
    );
    const item = { ...product, ...cartPurchaseTerms(product, true), productId: product.id };
    const cart = cartReducer(
      createEmptyCart(),
      { item, quantity: sample.quantity, type: "add" },
      true,
    );
    expect(cart.lines[0].quantity).toBe(sample.quantity);
    expect(stockSplit(cart.lines[0])).toEqual({
      available: sample.available,
      backordered: sample.backordered,
    });
  });
});

describe("one stock rule: in stock only when stock covers one first order", () => {
  it.each([
    // Packages of 10: 6 are held, not sold; 10 and 16 cover one first order.
    {
      belowPackage: { firstOrderableQuantity: 10, stockOnHand: 6 },
      owner: unit("OUT_OF_STOCK", 6, 10),
      status: "below-package",
      stockCount: 0,
      tone: "out-of-stock",
    },
    {
      owner: unit("LOW_STOCK", 10, 10),
      status: "in-stock",
      stockCount: 10,
      tone: "in-stock",
    },
    {
      owner: unit("IN_STOCK", 16, 10),
      status: "in-stock",
      stockCount: 16,
      tone: "in-stock",
    },
    // No package: the first order is the minimum, one piece.
    {
      owner: unit("IN_STOCK", 1),
      status: "in-stock",
      stockCount: 1,
      tone: "in-stock",
    },
    {
      belowPackage: { firstOrderableQuantity: 1, stockOnHand: 0.5 },
      owner: unit("OUT_OF_STOCK", 0.5),
      status: "below-package",
      stockCount: 0,
      tone: "out-of-stock",
    },
    {
      owner: unit("OUT_OF_STOCK", 0, 10),
      status: "out-of-stock",
      stockCount: 0,
      tone: "out-of-stock",
    },
    // Stock tracking off: the owner says UNKNOWN whatever it holds, and the shop never sells it.
    {
      availabilityUnknown: true,
      owner: { ...unit("UNKNOWN", 16, 10), stockTracked: false },
      status: "unknown",
      stockCount: 0,
      tone: "limited-stock",
    },
  ])(
    "$owner.availability with $owner.stockOnHand in packages of $owner.packageQuantity has status $status",
    ({ availabilityUnknown, belowPackage, owner, status, stockCount, tone }) => {
      const product = simple(owner);
      expect(product.stockCount).toBe(stockCount);
      expect(product.belowPackage).toEqual(belowPackage);
      expect(product.availabilityUnknown).toBe(availabilityUnknown);
      expect(shown(product)).toEqual({ status, tone });
    },
  );

  it("judges each variant of a group by its own first order; the group is in stock when one variant is", () => {
    const below = variant("a", unit("OUT_OF_STOCK", 6, 10));
    const mixed = group("IN_STOCK", below, variant("b", unit("IN_STOCK", 5)));
    expect(mixed.detail.variants.map(shown)).toEqual([
      { status: "below-package", tone: "out-of-stock" },
      { status: "in-stock", tone: "in-stock" },
    ]);
    expect(mixed.belowPackage).toBeUndefined();
    expect(shown(mixed)).toEqual({ status: "in-stock", tone: "in-stock" });
    // Two variants each holding 6 in packages of 10: 12 together still sell neither.
    const allBelow = group("OUT_OF_STOCK", below, variant("c", unit("OUT_OF_STOCK", 6, 10)));
    expect(allBelow.stockCount).toBe(0);
    expect(shown(allBelow)).toEqual({
      status: "below-package",
      tone: "out-of-stock",
    });
  });
});
