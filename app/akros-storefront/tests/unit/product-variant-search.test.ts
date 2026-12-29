import { expect, it } from "@rstest/core";
import {
  matchesProductVariantSearch,
  normalizeCatalogSearchTerm,
} from "@/lib/product-variant-search";

it("keeps variant filtering consistent with technical catalogue search without changing literal SKU equality", () => {
  const variant = {
    description: "Pozinkovaný",
    label: "M8 × 30 DIN7997",
    parameters: [],
    sku: "VR-1",
  };
  expect(
    matchesProductVariantSearch(variant, normalizeCatalogSearchTerm("DIN 7997 M8x30 pozinkovany")),
  ).toBe(true);
  expect(matchesProductVariantSearch(variant, normalizeCatalogSearchTerm("M8 x 50"))).toBe(false);
  expect(normalizeCatalogSearchTerm("DIN 7997")).not.toBe(normalizeCatalogSearchTerm("DIN7997"));
});
