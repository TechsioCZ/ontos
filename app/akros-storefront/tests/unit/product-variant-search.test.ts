import { expect, it } from "@rstest/core";
import {
  catalogSearchWords,
  foldStandards,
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

it.each([
  ["din-933", ["din933"]],
  ["ČSN-EN-ISO 4017", ["csn", "en", "iso4017"]],
  ["csneniso4017", ["csn", "en", "iso4017"]],
  ["EN 10025-2", ["en10025-2"]],
  ["ČSN 02 1101", ["csn021101"]],
  // Still being typed.
  ["din-", ["din"]],
  ["csn 02", ["csn02"]],
  // Not standards.
  ["zelen 5", ["zelen", "5"]],
  ["XDIN-933", ["xdin-933"]],
  ["M8 × 30", ["m8x30"]],
])("folds %s", (query, words) => {
  expect(catalogSearchWords(query)).toEqual(words);
});

it("folds a long row of standards that names none in one pass", () => {
  const row = `${"din ".repeat(20_000)}x`;
  const started = performance.now();
  expect(foldStandards(row)).toBe(row);
  // Quadratic work takes seconds here, one pass a few milliseconds.
  expect(performance.now() - started).toBeLessThan(1000);
});
