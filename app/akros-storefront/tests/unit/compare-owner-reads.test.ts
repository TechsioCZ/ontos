import { describe, expect, it } from "@rstest/core";
import { Schema } from "effect";
import {
  compareOwnerGroups,
  compareOwnerReads,
  FullCatalogAnswer,
  OwnerGroups,
} from "../../scripts/compare-owner-reads-core.mts";

const priceTiers = [
  { minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 },
  { minimumQuantity: 10, priceExcludingVatMinor: 90, priceMinor: 109 },
];
const unit = { minimumQuantity: 1, priceMinor: 109, stockCount: 0, unit: "ks", vatRate: 21 };
const variant = (id: string) => ({ ...unit, id, label: id, priceTiers, sku: id });
const product = (id: string) => ({
  ...unit,
  categoryId: "screws",
  currency: "CZK",
  detail: { priceTiers, variants: [variant("small"), variant("large")] },
  id,
  name: "Bolt",
  sku: id,
  slug: `bolt-${id}`,
  variantSummary: { count: 2 },
});
const bolt = product("bolt");
const shop = { products: [bolt] };

describe("full shop and owner comparisons", () => {
  it("joins by identity, not page or variant order, and never accepts two empty answers", () => {
    const other = product("other");
    const reversed = {
      ...bolt,
      detail: { priceTiers, variants: bolt.detail.variants.toReversed() },
    };
    expect(
      compareOwnerReads({ products: [bolt, other] }, { products: [other, reversed] }).equal,
    ).toBe(true);
    expect(compareOwnerReads({ products: [] }, { products: [] }).equal).toBe(false);
  });

  it("counts every missing product in both directions while bounding the examples", () => {
    const report = compareOwnerReads({ products: ["1", "2", "3", "4"].map(product) }, shop);
    expect(report.equal).toBe(false);
    expect(report.differences.missingFromOwners.count).toBe(4);
    expect(report.differences.missingFromOwners.examples).toHaveLength(3);
    expect(report.differences.missingFromShop).toEqual({
      count: 1,
      examples: [{ owners: "bolt-bolt", product: "bolt", shop: null }],
    });
  });

  it("reports changes to linked groups, variants, effective tier nets, VAT and sellable stock", () => {
    const linked = { ...bolt, catalogProductId: "catalog-bolt" };
    const changed = {
      ...linked,
      categoryId: "hardware",
      currency: "EUR",
      detail: {
        priceTiers,
        variants: [
          {
            ...variant("small"),
            availabilityUnknown: true,
            label: "Short",
            minimumQuantity: 2,
            priceMinor: 120,
            priceTiers: [{ minimumQuantity: 2, priceExcludingVatMinor: 100, priceMinor: 120 }],
            sku: "new",
            vatRate: 20,
          },
          variant("extra"),
        ],
      },
      id: "new-shop-id",
      name: "Screw",
      slug: "screw",
    };
    const { differences } = compareOwnerReads({ products: [linked] }, { products: [changed] });
    expect(Object.keys(differences).toSorted()).toEqual([
      "category",
      "currency",
      "gross",
      "id",
      "name",
      "net",
      "sku",
      "slug",
      "stock",
      "terms",
      "tiers",
      "variantMissingFromOwners",
      "variantMissingFromShop",
      "variantName",
      "vatRate",
    ]);
    expect(differences.net.examples).toEqual([
      { owners: 100, product: "catalog-bolt", shop: 90, variant: "small" },
    ]);
  });

  it("catches a standalone price break or held stock even when display price and saleable quantity agree", () => {
    const plain = { ...bolt, detail: { priceTiers, variants: [] }, variantSummary: { count: 0 } };
    const next = {
      ...plain,
      belowPackage: { firstOrderableQuantity: 10, stockOnHand: 3 },
      detail: { priceTiers: priceTiers.slice(1), variants: [] },
    };
    const { differences } = compareOwnerReads({ products: [plain] }, { products: [next] });
    expect(Object.keys(differences).toSorted()).toEqual(["stock", "tiers"]);
  });

  it("rejects incomplete or ambiguous evidence rather than overwriting duplicate identities", () => {
    const valid = Schema.is(FullCatalogAnswer);
    expect(valid(shop)).toBe(true);
    expect(valid({ products: [bolt, bolt] })).toBe(false);
    expect(valid({ products: [{ ...bolt, detail: { priceTiers: [], variants: [] } }] })).toBe(
      false,
    );
    const duplicates = bolt.detail.variants.map((row) => ({ ...row, catalogVariantId: "same" }));
    expect(valid({ products: [{ ...bolt, detail: { priceTiers, variants: duplicates } }] })).toBe(
      false,
    );
  });
});

const linkedVariant = (id: string) => ({ ...variant(id), catalogVariantId: `catalog-${id}` });
const ownerGroup = (id: string, variants: string[]) => ({
  detail: { variants: variants.map(linkedVariant) },
  id,
});
const curated = {
  ...bolt,
  catalogProductId: "first-link",
  detail: {
    priceTiers,
    variants: [linkedVariant("short"), linkedVariant("long"), variant("native")],
  },
  variantSummary: { count: 3 },
};

describe("Catalog sibling sets", () => {
  it("shows where every sibling went, including an unlinked native SKU that must not be auto-paired", () => {
    const owners = {
      products: [
        ownerGroup("first-link", ["short"]),
        ownerGroup("second", ["long"]),
        ownerGroup("third", ["native"]),
      ],
    };
    expect(Schema.is(OwnerGroups)(owners)).toBe(true);
    const report = compareOwnerGroups({ products: [curated] }, owners);
    expect(report).toMatchObject({
      equal: false,
      mergedOwnerGroups: 0,
      missingVariantsFromOwners: 1,
      missingVariantsFromShop: 1,
      shop: [
        {
          product: "bolt",
          variants: [
            { id: "short", oppositeProduct: "first-link" },
            { id: "long", oppositeProduct: "second" },
            { catalogVariantId: null, id: "native", oppositeProduct: null },
          ],
        },
      ],
      splitShopGroups: 1,
      unlinkedShopVariants: 1,
    });
    expect(report.owners.map((group) => group.product)).toEqual(["first-link", "second", "third"]);
  });

  it("identifies a merge across flattened shop products, not missing variants", () => {
    const plain = (id: string) => ({
      ...product(id),
      catalogVariantId: `catalog-${id}`,
      detail: { priceTiers, variants: [] },
      variantSummary: { count: 0 },
    });
    const merged = {
      ...bolt,
      detail: { priceTiers, variants: [linkedVariant("short"), linkedVariant("long")] },
      id: "group",
    };
    const report = compareOwnerReads(
      { products: [plain("short"), plain("long")] },
      { products: [merged] },
    );
    expect(report.groups).toMatchObject({
      equal: false,
      mergedOwnerGroups: 1,
      missingVariantsFromOwners: 0,
      missingVariantsFromShop: 0,
      owners: [
        { product: "group", variants: [{ oppositeProduct: "short" }, { oppositeProduct: "long" }] },
      ],
      splitShopGroups: 0,
    });
  });

  it("ignores sibling order and parent renaming but rejects duplicate ownership across parents", () => {
    const current = {
      ...bolt,
      detail: { priceTiers, variants: [linkedVariant("short"), linkedVariant("long")] },
    };
    const group = ownerGroup("new-id", ["long", "short"]);
    expect(compareOwnerGroups({ products: [current] }, { products: [group] }).equal).toBe(true);
    expect(Schema.is(OwnerGroups)({ products: [group, ownerGroup("another", ["short"])] })).toBe(
      false,
    );
    expect(
      Schema.is(FullCatalogAnswer)({ products: [current, { ...curated, id: "another" }] }),
    ).toBe(false);
  });
});
