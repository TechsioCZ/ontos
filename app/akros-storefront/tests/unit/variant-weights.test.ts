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

const named = (name: string, unit: string, extra = {}) => ({
  ...variantRecord(name, unit),
  ...extra,
});

const measuredProduct = {
  currency: "CZK",
  id: "profile-group",
  name: "Profile",
  slug: "profile",
  unit: "ks",
  variantRecords: [variantRecord("no-index")],
  variantSummary: { count: 1, minGrossPriceMinor: 121, stockOnHand: 10, units: ["ks"] },
  weightGrams: 20_000,
};

describe("owner parcel measurements", () => {
  it("inherits only a positive single-variant weight in the same sales unit", () => {
    const { variantSummary: _summary, ...noSummary } = measuredProduct;
    const [same, bundle, metre, group, unknown] = projectProducts({
      products: [
        measuredProduct,
        { ...measuredProduct, sourceUnit: "bal" },
        { ...measuredProduct, variantRecords: [variantRecord("rod", "m")] },
        { ...measuredProduct, variantSummary: { ...measuredProduct.variantSummary, count: 2 } },
        noSummary,
      ],
    }).products;
    expect(same.detail.variants[0]).toMatchObject({
      parcelWeightGrams: 20_000,
      sourceNetWeight: 20,
    });
    for (const product of [bundle, metre, group, unknown]) {
      expect(product.detail.variants[0]).not.toHaveProperty("parcelWeightGrams");
      expect(product.detail.variants[0]).not.toHaveProperty("sourceNetWeight");
    }
  });

  it.each([0, -1, Number.NaN, Infinity])(
    "keeps invalid parent grams %s out of the cart",
    (weightGrams) => {
      const [product] = projectProducts({
        products: [{ ...measuredProduct, weightGrams }],
      }).products;
      expect(product.detail.variants[0]).not.toHaveProperty("parcelWeightGrams");
    },
  );

  it("preserves the owner's length and variant grams even with no stock", () => {
    const [product] = projectProducts({
      products: [
        {
          ...measuredProduct,
          lengthMm: 1210,
          variantRecords: [
            {
              ...variantRecord("10076604020000", "m"),
              availability: "OUT_OF_STOCK",
              stockOnHand: 0,
              weightGrams: 20_100,
            },
          ],
          variantSummary: { count: 1, minGrossPriceMinor: 121, stockOnHand: 0, units: ["m"] },
        },
      ],
    }).products;
    expect(product.lengthMm).toBe(1210);
    expect(product.detail.variants[0]).toMatchObject({
      parcelWeightGrams: 20_100,
      sourceNetWeight: 20.1,
      stockCount: 0,
      unit: "m",
    });
  });

  it("measures a variant by its own length and an uncut metre line by its metres, except coils", () => {
    const [group, chain] = projectProducts({
      products: [
        {
          ...measuredProduct,
          variantRecords: [
            named("tyč 1000", "ks", { lengthMm: 1000, weightGrams: 7.07 }),
            named("tyč plochá 30x12", "m", { lengthMm: 12 }),
            named("lanko 4.0", "m"),
          ],
          variantSummary: { count: 3, minGrossPriceMinor: 121, units: ["ks", "m"] },
        },
        {
          ...measuredProduct,
          name: "ŘETĚZY NEREZOVÉ",
          variantRecords: [named("3.0", "m")],
        },
      ],
    }).products;
    const [rod, bar, rope] = group.detail.variants;
    expect(rod).toMatchObject({ lengthMm: 1000, parcelWeightGrams: 7.07 });
    expect(rod).not.toHaveProperty("straightMetres");
    expect(bar.straightMetres).toBe(true);
    expect(rope).not.toHaveProperty("straightMetres");
    expect(chain.detail.variants[0]).not.toHaveProperty("straightMetres");
  });

  it("keeps per-unit grams independent of pack size, metre stock and cutting stock length", () => {
    const cutting = {
      cuttingNetMinorPerCut: 100,
      enabled: true,
      freeCutsPerBar: 1,
      kerfMm: 1,
      minimumLengthMm: 100,
      productionLengthMm: 6000,
      stepMm: 1,
    };
    const [product] = projectProducts({
      products: [
        {
          ...measuredProduct,
          variantRecords: [
            { ...variantRecord("piece"), packageQuantity: 500, weightGrams: 20 },
            {
              ...variantRecord("rod", "m"),
              availability: "OUT_OF_STOCK",
              cutting,
              stockOnHand: 0.99,
              weightGrams: 10_000,
            },
            { ...variantRecord("10076604020000", "m"), weightGrams: 0 },
          ],
          variantSummary: { count: 3, minGrossPriceMinor: 121, units: ["ks", "m"] },
        },
      ],
    }).products;
    const [piece, rod, legacy] = product.detail.variants;
    expect(piece).toMatchObject({ parcelWeightGrams: 20, sourceNetWeight: 0.02, unit: "ks" });
    expect(rod).toMatchObject({
      cutting,
      parcelWeightGrams: 10_000,
      sourceNetWeight: 10,
      unit: "m",
    });
    expect(product).not.toHaveProperty("lengthMm");
    expect(legacy).toMatchObject({ sourceNetWeight: 0.001, unit: "m" });
    expect(legacy).not.toHaveProperty("parcelWeightGrams");
  });
});
