import { describe, expect, it } from "@rstest/core";
import {
  buildVariantCutHref,
  buildVariantDetailHref,
  buildVariantQuestionHref,
  buildVariantSelectionHref,
  parseVariantIds,
  readCutPreset,
  resolveVariantSelection,
} from "@/lib/product-variant-links";
import { fixtureProducts } from "../support/catalog-fixture";

describe("exact variant selection URLs", () => {
  it("only pre-fills the ordered variant and rejects unsafe quantities", () => {
    const link = new URL(
      buildVariantCutHref("trubka", "ordered-2", { length: 2000, pieces: 3 }),
      "https://example.test",
    );
    expect(link.searchParams.get("variantIds")).toBe("ordered-2");
    expect(readCutPreset(link.searchParams, "ordered-2")).toEqual({ length: 2000, pieces: 3 });
    expect(readCutPreset(link.searchParams, "other-variant")).toBeUndefined();
    link.searchParams.set("cutPieces", "1.5");
    expect(readCutPreset(link.searchParams, "ordered-2")).toBeUndefined();
  });

  it("opens and closes one detail without changing the shared selection or search", () => {
    const current = "variantIds=item-1%2Citem-2&variant=M6";
    const opened = new URL(
      buildVariantDetailHref("vruty", "item-2", current),
      "https://example.test",
    );
    expect(opened.searchParams.get("variantDetail")).toBe("item-2");
    expect(opened.searchParams.get("variantIds")).toBe("item-1,item-2");
    expect(opened.searchParams.get("variant")).toBe("M6");
    expect(buildVariantDetailHref("vruty", null, opened.search)).toBe(
      `/produkt/vruty?${current}#product-variants`,
    );
  });
  it("round-trips multiple IDs independently of free text and deduplicates them", () => {
    const product = fixtureProducts.find((item) => item.detail.variants.length > 2);
    if (product === undefined) {
      throw new Error("Variant fixture requires at least three variants");
    }
    const [a, b] = product.detail.variants;
    const url = new URL(
      buildVariantSelectionHref(product.slug, [a.id, b.id, a.id]),
      "https://example.test",
    );
    expect(
      resolveVariantSelection(
        product.detail.variants,
        url.searchParams.get("variantIds") ?? undefined,
      ).map((item) => item.id),
    ).toEqual([a.id, b.id]);
    expect(parseVariantIds([`${a.id},${b.id}`, a.id])).toEqual([a.id, b.id]);
    expect(resolveVariantSelection(product.detail.variants, "no-such-id")).toEqual([]);
  });
  it("keeps the largest catalog selection below a normal URL size budget", () => {
    const [largest] = fixtureProducts.toSorted(
      (a, b) => b.detail.variants.length - a.detail.variants.length,
    );
    expect(
      buildVariantSelectionHref(
        largest.slug,
        largest.detail.variants.map((item) => item.id),
      ).length,
    ).toBeLessThan(7000);
  });
  it("links questions to the selected product without putting customer text in the URL", () => {
    expect(buildVariantQuestionHref("vruty", ["item-1", "item-2"])).toBe(
      "/kontakty?product=vruty&variantIds=item-1%2Citem-2#primy-kontakt",
    );
    expect(buildVariantSelectionHref("vruty", [])).toBe("/produkt/vruty");
  });
});
