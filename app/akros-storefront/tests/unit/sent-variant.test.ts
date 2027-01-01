import { expect, it } from "@rstest/core";
import { sentVariantOf } from "@/ontos/catalog-projection";
import type { CatalogPageVariant } from "@/ontos/catalog-types";

it("sends a priced variant row without the Catalog id and discount scope the server used", () => {
  const shown = {
    id: "v",
    label: "M4 x 10",
    minimumQuantity: 1,
    parameters: [],
    priceMinor: 776,
    priceTiers: [{ minimumQuantity: 1, priceExcludingVatMinor: 641, priceMinor: 776 }],
    sku: "S-1",
    stockCount: 5,
    unit: "ks",
  };
  const price = { basePriceMinor: 1210, dealerDiscountBps: 1000, netMinor: 641 };
  const row: CatalogPageVariant = {
    ...shown,
    catalogVariantId: "catalog-v",
    customerPrice: { ...price, catalogVariantId: "catalog-v" },
    discountsExcluded: false,
  };
  expect(sentVariantOf(row)).toStrictEqual({ ...shown, customerPrice: price });
  expect(sentVariantOf({ ...shown, catalogVariantId: "catalog-v" })).toStrictEqual(shown);
});
