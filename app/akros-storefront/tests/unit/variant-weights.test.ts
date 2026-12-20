import { describe, expect, it } from "@rstest/core";
import { projectProducts } from "@/ontos/catalog-projection";
import { sourceUnitWeightKg } from "@/ontos/variant-weights";
import { buildVariantWeights } from "../../scripts/variant-weights.mjs";

const variantRecord = (sku: string, unit = "ks") => ({
  availability: "IN_STOCK",
  grossPriceMinor: 121,
  id: `variant-${sku}`,
  name: sku,
  priceMinor: 100,
  sku,
  sourceUnit: unit,
  stockOnHand: 10,
});

describe("source unit weights", () => {
  it("keeps only positive piece and metre weights and drops ambiguous SKUs", () => {
    const weights = buildVariantWeights([
      { detail: { variants: [] }, netWeight: 2.5, sku: "P1", unit: "ks" },
      {
        detail: {
          variants: [
            { sku: "V-ks", sourceNetWeight: 0.2, unit: "ks" },
            { sku: "V-m", sourceNetWeight: 0.06, unit: "m" },
            { sku: "V-zero", sourceNetWeight: 0, unit: "ks" },
            { sku: "V-set", sourceNetWeight: 1, unit: "set" },
            { sku: "DUP", sourceNetWeight: 1, unit: "ks" },
            { sku: "dup", sourceNetWeight: 2, unit: "ks" },
          ],
        },
        netWeight: 9,
        sku: "G",
        unit: "ks",
      },
    ]);
    expect(weights).toEqual({ p1: 2.5, "v-ks": 0.2, "v-m": 0.06 });
  });

  // Source feed: DIN 766/A4 2 mm chain, 0.001 kg per metre.
  it.each([
    { sku: "10076604020000", unit: "m", weightKg: 0.001 },
    { sku: " 10076604020000 ", unit: "M", weightKg: 0.001 },
  ])("resolves the feed weight for $sku sold by $unit", ({ sku, unit, weightKg }) => {
    expect(sourceUnitWeightKg(sku, unit)).toBe(weightKg);
  });

  it("does not assign a weight to an unknown SKU or a different sales unit", () => {
    expect(sourceUnitWeightKg("10076604020000", "bal")).toBeUndefined();
    expect(sourceUnitWeightKg("not-a-feed-sku", "ks")).toBeUndefined();
  });

  it("projects variant weights without inheriting them to the variant group", () => {
    const page = projectProducts({
      products: [
        {
          active: true,
          currency: "CZK",
          id: "product-1",
          name: "Chain",
          sku: "group",
          slug: "chain",
          variantRecords: [variantRecord("10076604020000", "m"), variantRecord("unknown-sku")],
          variantSummary: { count: 2, minGrossPriceMinor: 121, stockOnHand: 20, units: ["m"] },
        },
      ],
    });
    const [product] = page.products;
    expect(product.netWeight).toBeUndefined();
    expect(product.detail.variants.map((variant) => variant.sourceNetWeight)).toEqual([
      0.001,
      undefined,
    ]);
  });
});
