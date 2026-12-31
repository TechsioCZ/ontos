import { expect, it } from "@rstest/core";
import {
  foldSearchText,
  readSearchQuery,
  SEARCH_QUERY_MAX_LENGTH,
  technicalSearchText,
} from "@app/merchandise-storefront-contracts/search-text";
import { matchesProductVariantSearch } from "@/lib/product-variant-search";

it("keeps variant filtering consistent with technical catalogue search without changing literal SKU equality", () => {
  const variant = {
    description: "Pozinkovaný",
    label: "M8 × 30 DIN7997",
    parameters: [],
    sku: "VR-1",
  };
  expect(matchesProductVariantSearch(variant, readSearchQuery("DIN-7997 M8x30 pozinkovany"))).toBe(
    true,
  );
  expect(matchesProductVariantSearch(variant, readSearchQuery("M8 x 50"))).toBe(false);
  expect(foldSearchText("DIN 7997")).not.toBe(foldSearchText("DIN7997"));
});

it.each([
  ["din-933", ["din933"]],
  ["ČSN-EN-ISO 4017", ["csn", "en", "iso4017"]],
  ["csneniso4017", ["csn", "en", "iso4017"]],
  ["EN 10025-2", ["en10025-2"]],
  ["DIN\u00A0933", ["din933"]],
  ["ČSN 02 1101", ["csn021101"]],
  // Still being typed.
  ["din-", ["din"]],
  ["csn 02", ["csn02"]],
  // Not standards.
  ["zelen 5", ["zelen", "5"]],
  ["XDIN-933", ["xdin-933"]],
  ["isoenergie", ["isoenergie"]],
  ["M8 × 30", ["m8x30"]],
  // A dash alone is no word, and a word counts once.
  ["matice – matice", ["matice"]],
])("folds %s", (query, words) => {
  expect(readSearchQuery(query).words).toEqual(words);
});

it.each([
  ["standards in a row", "din ", "x"],
  ["glued standards", "din", "x"],
  ["dashes after a standard", "-", "x", "din"],
  ["spaces after a digit", " ", "y", "1"],
  ["numbers of a Czech standard", "csn02 ", "x"],
])("folds a long text of %s in one pass", (_, part, end, start = "") => {
  const row = `${start}${part.repeat(60_000)}${end}`;
  const started = performance.now();
  expect(technicalSearchText(row).length).toBeGreaterThan(0);
  // Quadratic work takes seconds here, one pass a few milliseconds.
  expect(performance.now() - started).toBeLessThan(1000);
});

it("reads no more of a query than its limit", () => {
  const { needle, words } = readSearchQuery("a1 b2 ".repeat(100_000));
  expect(needle.length).toBeLessThanOrEqual(SEARCH_QUERY_MAX_LENGTH);
  expect(words).toEqual(["a1", "b2"]);
});
