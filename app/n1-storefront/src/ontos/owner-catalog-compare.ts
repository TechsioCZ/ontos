import { isDeepStrictEqual } from "node:util";
import type { CatalogModel, ProductDetailModel, ProductVariantModel } from "./catalog-model";

// N1 distinguishes unknown price and stock, has no AKROS package model, and keys carts by public member id.
// A null is evidence: never coerce it to zero to fit the AKROS comparison's required numeric fields.
type Compared =
  | ProductDetailModel[keyof ProductDetailModel]
  | ProductVariantModel[keyof ProductVariantModel]
  | CatalogModel["categories"][number];
interface Example {
  readonly id: string;
  readonly owners: Compared;
  readonly shop: Compared;
}
export const comparison = () => {
  const differences = new Map<string, { count: number; examples: Example[] }>();
  const compare = (id: string, kind: string, shop: Compared, owners: Compared) => {
    if (isDeepStrictEqual(shop, owners)) {
      return;
    }
    const group: { count: number; examples: Example[] } = differences.get(kind) ?? {
      count: 0,
      examples: [],
    };
    group.count += 1;
    if (group.examples.length < 3) {
      group.examples.push({ id, owners, shop });
    }
    differences.set(kind, group);
  };
  const unit = (
    id: string,
    prefix: string,
    a: ProductVariantModel | ProductDetailModel,
    b: ProductVariantModel | ProductDetailModel,
  ) => {
    for (const field of [
      "name",
      "sku",
      "description",
      "image",
      "priceMinor",
      "priceExcludingVatMinor",
      "priceTiers",
      "stock",
      "unit",
      "parameters",
      "weightGrams",
    ] as const) {
      compare(id, `${prefix}.${field}`, a[field], b[field]);
    }
    compare(id, `${prefix}.badges`, a.labels ?? [], b.labels ?? []);
    compare(id, `${prefix}.stockQuantity`, a.stockQuantity, b.stockQuantity);
    compare(
      id,
      `${prefix}.originalPrice`,
      a.originalPriceMinor ?? null,
      b.originalPriceMinor ?? null,
    );
    compare(id, `${prefix}.minimum`, a.minimumQuantity, b.minimumQuantity);
    compare(id, `${prefix}.package`, a.packageQuantity ?? null, b.packageQuantity ?? null);
  };
  const detail = (a: ProductDetailModel, b?: ProductDetailModel) => {
    const { id } = a;
    compare(id, "address", a.slug, b?.slug ?? null);
    if (!b || a.id !== b.id) {
      compare(id, "addressTarget", a.id, b?.id ?? null);
      return;
    }
    unit(id, "product", a, b);
    for (const field of [
      "categoryId",
      "seoTitle",
      "seoDescription",
      "imageAlt",
      "images",
      "relatedProductIds",
      "manufacturer",
      "dimensionsText",
      "paragraphs",
      "documents",
      "priceFrom",
      "variantCount",
    ] as const) {
      compare(id, field, a[field] ?? null, b[field] ?? null);
    }
    compare(
      id,
      "memberOrder",
      a.variants.map((item) => item.id),
      b.variants.map((item) => item.id),
    );
    const right = new Map(b.variants.map((item) => [item.id, item]));
    for (const old of a.variants) {
      const next = right.get(old.id);
      const key = `${id}/${old.id}`;
      if (next) {
        unit(key, "variant", old, next);
        compare(key, "variant.attributes", old.attributes, next.attributes);
      } else {
        compare(key, "missingMember", old.sku, null);
      }
    }
    for (const extra of b.variants) {
      if (!a.variants.some((old) => old.id === extra.id)) {
        compare(`${id}/${extra.id}`, "extraMember", null, extra.sku);
      }
    }
  };
  const navigation = (a: CatalogModel, b: CatalogModel) => {
    const bySlug = new Map(b.categories.map((category) => [category.slug, category]));
    for (const category of a.categories) {
      compare(category.slug, "navigation", category, bySlug.get(category.slug) ?? null);
      bySlug.delete(category.slug);
    }
    for (const category of bySlug.values()) {
      compare(category.slug, "extraCategory", null, category);
    }
    compare(
      "homepage",
      "featuredOrder",
      a.products.map((item) => item.id),
      b.products.map((item) => item.id),
    );
  };
  const report = () => ({
    differences: Object.fromEntries(differences),
    equal: differences.size === 0,
  });
  return { compare, detail, navigation, report };
};
