import { describe, expect, it } from "@rstest/core";
import { getVariantRangeFilters } from "@app/merchandise-storefront-contracts/variant-ranges";
import type { CatalogProductVariant } from "@/ontos/catalog-types";

const product = { name: "VRUTY SE ZÁPUSTNOU HLAVOU S KŘÍŽOVOU DRÁŽKOU DIN 7997/A2" };
const variant: CatalogProductVariant = {
  id: "variant",
  isAction: false,
  isNew: false,
  isRecommended: false,
  isSale: false,
  label: "vrut 3,5 x 16 /A2",
  minimumQuantity: 100,
  parameters: [],
  priceMinor: 120,
  priceTiers: [],
  sku: "10799700035016",
  sourceId: "source",
  stockCount: 5000,
  unit: "ks",
};

describe("variant filter dimensions", () => {
  it("keeps price and material out of fastener filters and accepts Czech decimals", () => {
    const variants = [
      { ...variant, id: "a", label: "vrut 3,5 x 16 /A2", parameters: [] },
      { ...variant, id: "b", label: "vrut 4.5 x 25 /A4", parameters: [], priceMinor: 99_000 },
    ];
    const filters = getVariantRangeFilters(product, variants);
    expect(filters.map((filter) => [filter.dimension, filter.bounds, filter.step])).toEqual([
      ["diameter", [3.5, 4.5], 0.1],
      ["length", [16, 25], 1],
    ]);
    expect(filters.map((filter) => [filter.dimension, filter.unit])).toEqual([
      ["diameter", "mm"],
      ["length", "mm"],
    ]);
    expect(filters[0].values.get("b")).toBe(4.5);
  });

  it("uses thickness, width and length for sheets, not diameter", () => {
    const filters = getVariantRangeFilters({ name: "PLECHY BROUŠENÉ" }, [
      { ...variant, id: "a", label: "plech 0.5x1000x2000", parameters: [] },
      { ...variant, id: "b", label: "plech 1.0x1250x2500", parameters: [] },
    ]);
    expect(filters.map((filter) => filter.dimension)).toEqual(["thickness", "width", "length"]);
    expect(filters[0].bounds).toEqual([0.5, 1]);
  });

  it("distinguishes a round tube's wall from a rectangular tube's height", () => {
    const variants = [
      { ...variant, id: "a", label: "trubka 20x1.5", parameters: [] },
      { ...variant, id: "b", label: "trubka 30x2.0", parameters: [] },
    ];
    expect(
      getVariantRangeFilters({ name: "TRUBKY KRUHOVÉ" }, variants).map(
        (filter) => filter.dimension,
      ),
    ).toEqual(["outerDiameter", "wallThickness"]);
    expect(
      getVariantRangeFilters(
        { name: "TRUBKY ČTVERCOVÉ" },
        variants.map((item) => ({ ...item, label: item.label.replace("x", "x25x") })),
      ).map((filter) => filter.dimension),
    ).toEqual(["width", "wallThickness"]);
  });

  it("does not assign made-up dimensions to unknown families or three-part fasteners", () => {
    const variants = [
      { ...variant, id: "a", label: "destička 45x16", parameters: [] },
      { ...variant, id: "b", label: "destička 81x25", parameters: [] },
    ];
    expect(getVariantRangeFilters({ name: "DESTIČKY" }, variants)).toEqual([]);
    expect(
      getVariantRangeFilters(
        product,
        variants.map((item) => ({ ...item, label: `${item.label}x2` })),
      ),
    ).toEqual([]);
  });

  it("uses explicit complete parameters without inventing a missing unit", () => {
    const variants = [2.2, 2.7].map((value, index) => ({
      ...variant,
      id: String(index),
      parameters: [{ label: "Vnitřní průměr", unit: "", value: String(value) }],
    }));
    expect(
      getVariantRangeFilters({ name: "PODLOŽKY" }, variants).map((filter) => [
        filter.bounds,
        filter.unit,
      ]),
    ).toEqual([[[2.2, 2.7], undefined]]);
    expect(
      getVariantRangeFilters({ name: "PODLOŽKY" }, [
        variants[0],
        { ...variants[1], parameters: [] },
      ]),
    ).toEqual([]);
  });

  it("takes the parameter staff edit over the label and omits other units and constant or incomplete ranges", () => {
    const variants = [
      {
        ...variant,
        id: "a",
        label: "vrut 3x30",
        parameters: [{ label: "Délka", unit: "mm", value: "60" }],
      },
      { ...variant, id: "b", label: "vrut 4x70", parameters: [] },
    ];
    // The staff-edited "Délka" (60 mm) wins over the label's 30.
    expect(getVariantRangeFilters(product, variants).map((filter) => filter.id)).toEqual([
      "diameter",
      "length",
    ]);
    // A parameter in another unit never silently becomes a filter.
    expect(
      getVariantRangeFilters(product, [
        { ...variants[0], parameters: [{ label: "Délka", unit: "cm", value: "6" }] },
        variants[1],
      ]).map((filter) => filter.id),
    ).toEqual(["diameter"]);
    expect(getVariantRangeFilters(product, [variants[0]])).toEqual([]);
    expect(getVariantRangeFilters(product, [variants[1], { ...variants[1], id: "c" }])).toEqual([]);
    expect(
      getVariantRangeFilters(product, [variants[0], { ...variants[1], label: "bez rozměrů" }]),
    ).toEqual([]);
  });
});
