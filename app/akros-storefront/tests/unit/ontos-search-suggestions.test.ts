import { expect, it } from "@rstest/core";
import { cs } from "@/i18n/cs";
import { CatalogSearchMatchError, projectProducts } from "@/ontos/catalog-projection";
import { matchSearchVariants, toRemoteSuggestion } from "@/ontos/search-suggestions";
import { readSearchVariantMatches } from "@/ontos/search-variants";
import { testMarket } from "../support/market-fixture";

const offer = {
  availability: "IN_STOCK",
  currency: "CZK",
  displayPriceExcludingVatMinor: 10_000,
  grossPriceMinor: 12_100,
  id: "v1",
  name: "M8 × 30",
  priceMinor: 10_000,
  sku: "DIN-M8",
  stockOnHand: 37,
  unit: "ks",
};
const product = {
  currency: "CZK",
  id: "p1",
  name: "DIN 933",
  slug: "din-933",
  variantSummary: { count: 1, minGrossPriceMinor: 12_100, stockOnHand: 37, units: ["ks"] },
};

it("uses the selected offer's net amount for a company's buyer and gross for retail without changing shared evidence", async () => {
  const { products } = projectProducts({
    market: testMarket,
    products: [{ ...product, searchMatch: { kind: "single", variant: offer } }],
  });
  const matches = await readSearchVariantMatches(products, offer.sku);
  const match = matches.get(product.id);
  const business = toRemoteSuggestion(products[0], offer.sku, cs, match, { business: true });
  const retail = toRemoteSuggestion(products[0], offer.sku, cs, match, { business: false });
  expect(business).toMatchObject({
    priceExcludesVat: true,
    priceMinor: 10_000,
    stockLabel: "Skladem 37 ks",
  });
  expect(retail).toMatchObject({
    path: "/produkt/din-933?variantIds=v1#product-variants",
    priceMinor: 12_100,
    stockLabel: cs.product.stockStatus["in-stock"],
    variantSku: offer.sku,
  });
  expect(retail.priceExcludesVat).toBeUndefined();
});

it("does not match an inactive SKU or offer a group with no active variant", () => {
  const hidden = { ...offer, active: false, id: "v2", sku: "DIN-HIDDEN" };
  const { products } = projectProducts({
    market: testMarket,
    products: [
      { ...product, variantRecords: [hidden, offer] },
      { ...product, id: "inactive", variantRecords: [hidden] },
    ],
  });
  expect(products.map(({ id }) => id)).toEqual([product.id]);
  expect(matchSearchVariants(products[0], hidden.sku).matching).toEqual([]);
  expect(matchSearchVariants(products[0], offer.sku).matching.map(({ id }) => id)).toEqual([
    offer.id,
  ]);
});

it("rejects inactive flags in a compact offer instead of exposing an unvalidated variant", () => {
  const searchMatch = { kind: "single", variant: { ...offer, active: false } };
  expect(() =>
    projectProducts({ market: testMarket, products: [{ ...product, searchMatch }] }),
  ).toThrow(CatalogSearchMatchError);
});
