import { expect, it } from "@rstest/core";
import { cs } from "@/i18n/cs";
import { en } from "@/sroubshop/i18n/en";
import { sk } from "@/sroubshop/i18n/sk";

it("labels matches across pages, not the number of rows on the current page", () => {
  expect(cs.variants.matchCount(47, 47)).toBe("Odpovídající varianty: 47 z 47");
  expect(sk.variants.matchCount(47, 47)).toBe("Zodpovedajúce varianty: 47 z 47");
  expect(en.variants.matchCount(47, 47)).toBe("Matching variants: 47 of 47");
});

it("keeps the filtered count first and formats the total for the market", () => {
  expect(cs.variants.matchCount(0, 12_345)).toBe("Odpovídající varianty: 0 z 12\u00A0345");
  expect(sk.variants.matchCount(1, 12_345)).toBe("Zodpovedajúce varianty: 1 z 12\u00A0345");
  expect(en.variants.matchCount(23, 12_345)).toBe("Matching variants: 23 of 12,345");
});
