// Test fixture: Kai's generated AKROS catalog (the OntOS seed input) in the storefront model shape.
import { createCatalog } from "@/ontos/catalog-model";
import rawCatalog from "@/catalog-import/generated/catalog.generated.json";
import rawCategories from "@/catalog-import/generated/categories.generated.json";
import { isStoreCurrency } from "@/lib/format";
import type { CatalogCategory, CatalogProduct } from "@/ontos/catalog-types";

type SeedProduct = (typeof rawCatalog.products)[number];

/** The owner's `variantSummary` for a seed product (active, priced variants). */
const withVariantSummary = (product: SeedProduct): CatalogProduct => {
  const { currency } = product;
  if (!isStoreCurrency(currency)) {
    throw new Error(`Unsupported currency for seed product ${product.slug}`);
  }
  const priced = product.detail.variants.filter((variant) => variant.priceMinor > 0);
  return {
    ...product,
    alternateSlugs: { cs: product.slug },
    currency,
    variantSummary: {
      count: priced.length,
      minGrossPriceMinor:
        priced.length > 0 ? Math.min(...priced.map((variant) => variant.priceMinor)) : null,
      stockOnHand: priced.reduce((sum, variant) => sum + variant.stockCount, 0),
      units: [...new Set(priced.map((variant) => variant.unit))].toSorted(),
    },
  };
};

export const fixtureProducts = rawCatalog.products.map(withVariantSummary);
export const fixtureCategories: CatalogCategory[] = rawCategories.categories;
export const fixtureCatalog = createCatalog(
  { homepageFeaturedProductIds: rawCatalog.homepageFeaturedProductIds, products: fixtureProducts },
  { categories: fixtureCategories },
);

/** What an OntOS `categorySlug` read returns: products of the category and its descendants. */
export const fixtureCategoryProducts = (slug: string): CatalogProduct[] => {
  const root = fixtureCatalog.getCategoryBySlug(slug);
  if (!root) {
    return [];
  }
  const ids = new Set([root.id]);
  for (let size = 0; size !== ids.size;) {
    ({ size } = ids);
    for (const category of fixtureCategories) {
      if (category.parentId !== null && category.parentId !== "" && ids.has(category.parentId)) {
        ids.add(category.id);
      }
    }
  }
  return fixtureProducts.filter((product) => ids.has(product.categoryId));
};

/** A listing card: the owner sends no variant records, parameters or description paragraphs. */
export const asCard = (product: CatalogProduct): CatalogProduct => ({
  ...product,
  detail: { ...product.detail, descriptionParagraphs: [], parameters: [], variants: [] },
});
