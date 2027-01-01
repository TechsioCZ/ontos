import assert from "node:assert/strict";
import { describe, expect, it } from "@rstest/core";
import { Struct } from "effect";
import { cs } from "@/i18n/cs";
import { createCatalog, toProductCard } from "@/ontos/catalog-model";

import { matchSearchVariants, searchHitPath, toSearchGridItem } from "@/ontos/search-suggestions";
import { fixtureCatalog, fixtureProducts } from "../support/catalog-fixture";

const {
  getCategoryBySlug,
  getCategoryTrail,
  getHomepageFeaturedProducts,
  getProductBySlug,
  toProductSummary,
} = fixtureCatalog;

const node = (id: string, parentId: string | null, position: number) => ({
  hasChildren: false,
  id,
  name: id,
  parentId,
  position,
  slug: id,
});

describe("catalog model", () => {
  it("resolves a category trail from the navigation tree", () => {
    const category = getCategoryBySlug("a-2-141");
    assert.ok(category);
    expect(getCategoryTrail(category).map((entry) => entry.slug)).toEqual([
      "nerezovy-spojovaci-material",
      "vruty",
      "vruty-do-dreva",
      "din-7997",
      "a-2-141",
    ]);
  });

  it("lists arbitrary published roots and children in owner position order", () => {
    const model = createCatalog(
      { homepageFeaturedProductIds: [], products: [] },
      {
        categories: [
          node("new-child-b", "new-root", 2),
          node("other-root", null, 2),
          node("new-root", null, 1),
          node("new-child-a", "new-root", 1),
          node("new-leaf", "new-child-a", 1),
        ],
      },
    );
    expect(model.getSidebarCategories().map(({ id }) => id)).toEqual([
      "new-root",
      "new-child-a",
      "new-child-b",
      "other-root",
    ]);
    expect(model.getSidebarCategories("new-child-a").map(({ id }) => id)).toEqual([
      "new-root",
      "new-child-a",
      "new-child-b",
      "other-root",
      "new-leaf",
    ]);
  });

  it("returns sixteen distinct purchasable homepage products backed by source records", () => {
    const homepageProducts = getHomepageFeaturedProducts();

    expect(homepageProducts).toHaveLength(16);
    expect(new Set(homepageProducts.map((product) => product.id)).size).toBe(16);
    expect(homepageProducts.every((product) => product.priceMinor > 0)).toBe(true);
    expect(homepageProducts.slice(0, 4).map((product) => product.featuredPosition)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(homepageProducts.slice(4).every((product) => product.isRecommended)).toBe(true);
    expect(homepageProducts.some((product) => product.name.trim() === "AKCE")).toBe(false);
    expect(homepageProducts.map((product) => getProductBySlug(product.slug))).toEqual(
      homepageProducts,
    );
  });

  it("summarizes compatible variant stock without hiding the varying price", () => {
    const product = getProductBySlug("vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2");

    expect(product && toProductSummary(product)).toMatchObject({
      priceIsFrom: true,
      stock: {
        kind: "quantity",
        status: "in-stock",
        stockCount: 9903,
        unit: "ks",
      },
    });
  });

  it("does not add stock from variants with incompatible units", () => {
    const product = getProductBySlug("profilovana-stresni-krytina-product-35919");

    expect(product && toProductSummary(product)).toMatchObject({
      priceIsFrom: true,
      stock: {
        kind: "variants",
        status: "in-stock",
      },
    });
  });

  it("shows a price for a single-variant group, but not a lower bound for several variants", () => {
    const single = fixtureProducts.find((product) => product.variantSummary.count === 1);
    const group = fixtureProducts.find((product) => product.variantSummary.count > 1);
    assert.ok(single);
    assert.ok(group);
    expect(toProductSummary(single)).toMatchObject({ hasVariants: true, priceIsFrom: false });
    expect(toProductSummary(group)).toMatchObject({ hasVariants: true, priceIsFrom: true });
  });
});

describe("listing card props", () => {
  it("carries every summary field the card reads and no undefined key", () => {
    const withoutOptionals = fixtureProducts.map((product) =>
      Struct.omit(product, ["originalPriceMinor", "packageQuantity", "quantityStep"]),
    );
    for (const product of [...fixtureProducts, ...withoutOptionals]) {
      const card = toProductCard(product);
      const { categoryId, featuredPosition, ...shown } = toProductSummary(product);
      expect(card).toStrictEqual(shown);
      expect({ categoryId, featuredPosition }).toStrictEqual({
        categoryId: product.categoryId,
        featuredPosition: product.featuredPosition,
      });
      expect([...Object.values(card), ...Object.values(card.stock)]).not.toContain(undefined);
    }
  });

  it("never lends a group's comparison or net price to its one matching variant", () => {
    const group = fixtureProducts.find((product) => product.variantSummary.count > 1);
    assert.ok(group);
    const [leaf] = group.detail.variants;
    const item = toSearchGridItem(
      { ...toProductCard(group), originalPriceMinor: 999_999, priceExcludingVatMinor: 1 },
      leaf.sku,
      cs,
      { matching: [{ ...Struct.omit(leaf, ["originalPriceMinor"]), priceTiers: [] }] },
    );
    expect(item.variantId).toBe(leaf.id);
    expect(item).not.toHaveProperty("originalPriceMinor");
    expect(item).not.toHaveProperty("priceExcludingVatMinor");
  });
});

describe("search variant routing", () => {
  it("preserves all exact variants when the source reuses a SKU", () => {
    const product = getProductBySlug("dvojniply-typ-310-mat-1-4404");
    assert.ok(product);
    const { matching } = matchSearchVariants(product, "3dn31028000000025");
    expect(matching.map(({ id }) => id).toSorted()).toEqual(["item-2238", "item-37855"]);
  });

  it("needs no variant when the product itself matches", () => {
    const product = getProductBySlug("vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2");
    assert.ok(product);
    expect(matchSearchVariants(product, product.name).matching).toEqual([]);
  });

  it("links one hit exactly, several hits through the query filter and no hit to the product", () => {
    const product = getProductBySlug("matice-nytovaci-se-zapustnou-hlavou-an-1972-a2");
    assert.ok(product);
    const one = matchSearchVariants(product, "10197200040300");
    expect(one.matching.map(({ id }) => id)).toEqual(["item-9025"]);
    const [variant] = one.matching;
    assert.ok(variant !== undefined);
    const two = {
      matching: [
        { ...variant, id: "a" },
        { ...variant, id: "b" },
      ],
    };
    expect(searchHitPath("matice", "1019", true, one)).toBe(
      "/produkt/matice?variantIds=item-9025#product-variants",
    );
    expect(searchHitPath("matice", " M6 ", true, two)).toBe(
      "/produkt/matice?variant=M6#product-variants",
    );
    expect(searchHitPath("matice", "M6", true, { matching: [] })).toBe("/produkt/matice");
    expect(searchHitPath("matice", "M6", true)).toBe("/produkt/matice?variant=M6#product-variants");
    expect(searchHitPath("matice", "M6", false)).toBe("/produkt/matice");
  });
});
