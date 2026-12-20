import { describe, expect, it } from "@rstest/core";

import { cs } from "@/i18n/cs";
import { getProductStockStatus, productStockTone, stockStatusLabel } from "@/lib/product-stock";
import { projectProducts } from "@/ontos/catalog-projection";

describe("getProductStockStatus", () => {
  it("follows the owner: stock held below one package is named and never sold", () => {
    const belowPackage = { firstOrderableQuantity: 10, stockOnHand: 6 };
    expect(getProductStockStatus({ stockCount: 10 })).toBe("in-stock");
    expect(getProductStockStatus({ stockCount: 0 })).toBe("out-of-stock");
    expect(getProductStockStatus({ belowPackage, stockCount: 0 })).toBe("below-package");
    expect(getProductStockStatus({ availabilityUnknown: true, belowPackage, stockCount: 0 })).toBe(
      "unknown",
    );
    expect(stockStatusLabel(cs, "below-package", belowPackage, "ks")).toBe(
      "Skladem 6 ks, prodej po 10 ks",
    );
    expect(stockStatusLabel(cs, "below-package", { stockOnHand: 12 }, "ks")).toBe(
      "Skladem méně než balení",
    );
  });
});

/** The owner's verdict (Merchandise `availabilityOf`) as the storefront projects and words it. */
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
          units: ["ks"],
        },
      },
    ],
  });
const shown = (item: Parameters<typeof getProductStockStatus>[0] & { unit: string }) => {
  const status = getProductStockStatus(item);
  return {
    label: stockStatusLabel(cs, status, item.belowPackage, item.unit),
    status,
    tone: productStockTone(status),
  };
};

describe("one stock rule: in stock only when stock covers one first order", () => {
  it.each([
    // Packages of 10: 6 are held, not sold; 10 and 16 cover one first order.
    {
      belowPackage: { firstOrderableQuantity: 10, stockOnHand: 6 },
      label: "Skladem 6 ks, prodej po 10 ks",
      owner: unit("OUT_OF_STOCK", 6, 10),
      status: "below-package",
      stockCount: 0,
      tone: "out-of-stock",
    },
    {
      label: "Skladem",
      owner: unit("LOW_STOCK", 10, 10),
      status: "in-stock",
      stockCount: 10,
      tone: "in-stock",
    },
    {
      label: "Skladem",
      owner: unit("IN_STOCK", 16, 10),
      status: "in-stock",
      stockCount: 16,
      tone: "in-stock",
    },
    // No package: the first order is the minimum, one piece.
    {
      label: "Skladem",
      owner: unit("IN_STOCK", 1),
      status: "in-stock",
      stockCount: 1,
      tone: "in-stock",
    },
    {
      belowPackage: { firstOrderableQuantity: 1, stockOnHand: 0.5 },
      label: "Skladem 0,5 ks, prodej po 1 ks",
      owner: unit("OUT_OF_STOCK", 0.5),
      status: "below-package",
      stockCount: 0,
      tone: "out-of-stock",
    },
    {
      label: "Není skladem",
      owner: unit("OUT_OF_STOCK", 0, 10),
      status: "out-of-stock",
      stockCount: 0,
      tone: "out-of-stock",
    },
    // Stock tracking off: the owner says UNKNOWN whatever it holds, and the shop never sells it.
    {
      availabilityUnknown: true,
      label: "Dostupnost nelze ověřit",
      owner: { ...unit("UNKNOWN", 16, 10), stockTracked: false },
      status: "unknown",
      stockCount: 0,
      tone: "limited-stock",
    },
  ])(
    "$owner.availability with $owner.stockOnHand in packages of $owner.packageQuantity reads „$label“",
    ({ availabilityUnknown, belowPackage, label, owner, status, stockCount, tone }) => {
      const product = simple(owner);
      expect(product.stockCount).toBe(stockCount);
      expect(product.belowPackage).toEqual(belowPackage);
      expect(product.availabilityUnknown).toBe(availabilityUnknown);
      expect(shown(product)).toEqual({ label, status, tone });
    },
  );

  it("judges each variant of a group by its own first order; the group is in stock when one variant is", () => {
    const below = variant("a", unit("OUT_OF_STOCK", 6, 10));
    const mixed = group("IN_STOCK", below, variant("b", unit("IN_STOCK", 5)));
    expect(mixed.detail.variants.map(shown)).toEqual([
      { label: "Skladem 6 ks, prodej po 10 ks", status: "below-package", tone: "out-of-stock" },
      { label: "Skladem", status: "in-stock", tone: "in-stock" },
    ]);
    expect(mixed.belowPackage).toBeUndefined();
    expect(shown(mixed)).toEqual({ label: "Skladem", status: "in-stock", tone: "in-stock" });
    // Two variants each holding 6 in packages of 10: 12 together still sell neither.
    const allBelow = group("OUT_OF_STOCK", below, variant("c", unit("OUT_OF_STOCK", 6, 10)));
    expect(allBelow.stockCount).toBe(0);
    expect(shown(allBelow)).toEqual({
      label: "Skladem méně než balení",
      status: "below-package",
      tone: "out-of-stock",
    });
  });
});
