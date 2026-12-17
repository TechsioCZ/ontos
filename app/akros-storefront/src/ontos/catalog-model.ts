import type {
  CatalogCategory,
  CatalogData,
  CatalogProduct,
  CatalogPromotionItem,
  CatalogProductSummary,
  CategoryData,
} from "@/ontos/catalog-types";
import { getProductStockStatus } from "@/lib/product-stock";
import { assertCategoryForest } from "@app/merchandise/domain/category-forest";

// `localeCompare(other, "cs")` builds this collator for every comparison; sorting 2,000+ categories did that 20,000 times.
const czech = new Intl.Collator("cs");
const byPositionAndName = (left: CatalogCategory, right: CatalogCategory) =>
  left.position - right.position || czech.compare(left.name, right.name);

interface CategoryIndex {
  byId: Map<string, CatalogCategory>;
  bySlug: Map<string, CatalogCategory>;
  /** Each parent's children (`null`: the roots), in the same order. */
  children: Map<string | null, CatalogCategory[]>;
  /** Every category by position, then Czech name. */
  sorted: CatalogCategory[];
}
/**
 * Records by the slug the request language shows and by their slug in every other shop language, so a link in another
 * language still finds its page (which then redirects to `slug`). The shown slug wins.
 */
const bySlugIn = <A extends { alternateSlugs?: Readonly<Record<string, string>>; slug: string }>(
  records: readonly A[],
): Map<string, A> =>
  new Map([
    ...records.flatMap((record) =>
      Object.values(record.alternateSlugs ?? {}).map((slug) => [slug, record] as const),
    ),
    ...records.map((record) => [record.slug, record] as const),
  ]);

// The navigation tree is one array shared by every visit while it is cached (catalog-server.ts): validate, index and
// sort it once per array instead of on every catalogue model of every render.
const categoryIndexes = new WeakMap<readonly CatalogCategory[], CategoryIndex>();
const indexCategories = (categories: readonly CatalogCategory[]): CategoryIndex => {
  const held = categoryIndexes.get(categories);
  if (held !== undefined) {
    return held;
  }
  assertCategoryForest(categories, "projection");
  const sorted = categories.toSorted(byPositionAndName);
  const children = new Map<string | null, CatalogCategory[]>();
  for (const category of sorted) {
    const siblings = children.get(category.parentId);
    if (siblings === undefined) {
      children.set(category.parentId, [category]);
    } else {
      siblings.push(category);
    }
  }
  const index: CategoryIndex = {
    byId: new Map(categories.map((category) => [category.id, category] as const)),
    bySlug: bySlugIn(categories),
    children,
    sorted,
  };
  categoryIndexes.set(categories, index);
  return index;
};

// Listing cards carry no variant records: a group's stock comes from the owner's variant summary.
const summarizeProductStock = (product: CatalogProduct): CatalogProductSummary["stock"] => {
  const { belowPackage, variantSummary } = product;
  const status = getProductStockStatus(product);
  if (variantSummary.count !== 0 && variantSummary.units.length !== 1) {
    return { kind: "variants", status };
  }

  const stock: Extract<CatalogProductSummary["stock"], { kind: "quantity" }> = {
    kind: "quantity",
    minimumQuantity: product.minimumQuantity,
    status,
    stockCount: product.stockCount,
    unit: variantSummary.count === 0 ? product.unit : variantSummary.units[0],
  };
  if (variantSummary.count === 0) {
    stock.quantityStep = product.quantityStep;
    stock.packageQuantity = product.packageQuantity;
  }
  if (belowPackage !== undefined) {
    stock.belowPackage = belowPackage;
  }
  return stock;
};

export const createCatalog = (catalogData: CatalogData, categoryData: CategoryData) => {
  const {
    byId: categoriesById,
    bySlug: categoriesBySlug,
    children: childCategories,
    sorted: sortedCategories,
  } = indexCategories(categoryData.categories);
  const productsById = new Map(
    catalogData.products.map((product) => [product.id, product] as const),
  );
  const productsBySlug = bySlugIn(catalogData.products);

  const getCategories = (): CatalogCategory[] => [...sortedCategories];

  const getChildCategories = (parentId: string): CatalogCategory[] => [
    ...(childCategories.get(parentId) ?? []),
  ];

  const getCategoryBySlug = (slug: string): CatalogCategory | undefined =>
    categoriesBySlug.get(slug);

  const getCategoryById = (id: string): CatalogCategory | undefined => categoriesById.get(id);

  const getCategoryTrail = (category: CatalogCategory): CatalogCategory[] => {
    const trail: CatalogCategory[] = [category];
    let { parentId } = category;

    while (parentId !== null && parentId !== "") {
      const parent = categoriesById.get(parentId);
      if (!parent) {
        break;
      }
      trail.unshift(parent);
      ({ parentId } = parent);
    }

    return trail;
  };

  const getSidebarCategories = (activeSlug?: string): CatalogCategory[] => {
    const categories: CatalogCategory[] = [];
    const includedIds = new Set<string>();
    const appendCategory = (category: CatalogCategory | undefined) => {
      if (!category || includedIds.has(category.id)) {
        return;
      }
      includedIds.add(category.id);
      categories.push(category);
    };

    for (const root of childCategories.get(null) ?? []) {
      appendCategory(root);
      for (const child of childCategories.get(root.id) ?? []) {
        appendCategory(child);
      }
    }

    const activeCategory =
      activeSlug !== undefined && activeSlug !== "" ? getCategoryBySlug(activeSlug) : undefined;
    if (activeCategory !== undefined) {
      const activeTrail = getCategoryTrail(activeCategory);
      if (includedIds.has(activeTrail[0].id)) {
        for (const category of activeTrail.slice(1)) {
          appendCategory(category);
          for (const child of childCategories.get(category.id) ?? []) {
            appendCategory(child);
          }
        }
      }
    }

    return categories;
  };

  const getProducts = (): CatalogProduct[] => [...catalogData.products];

  const getRecommendedProducts = (): CatalogProduct[] =>
    getProducts().filter((product) => product.isRecommended);

  const getHomepageFeaturedProducts = (): CatalogProduct[] => {
    const configuredProducts = catalogData.homepageFeaturedProductIds.flatMap((productId) => {
      const product = productsById.get(productId);
      return product ? [product] : [];
    });
    const selectedProducts = new Map<string, CatalogProduct>();

    for (const product of [...configuredProducts, ...getRecommendedProducts()]) {
      const excluded =
        product.priceMinor <= 0 || product.name.trim().toLocaleUpperCase("cs-CZ") === "AKCE";
      if (!excluded) {
        selectedProducts.set(product.id, product);
        if (selectedProducts.size === 16) {
          break;
        }
      }
    }

    return [...selectedProducts.values()];
  };

  const getNewProducts = (): CatalogProduct[] =>
    getProducts()
      .filter((product) => product.isNew)
      .toSorted(
        (left, right) =>
          (left.featuredPosition ?? Number.MAX_SAFE_INTEGER) -
            (right.featuredPosition ?? Number.MAX_SAFE_INTEGER) ||
          czech.compare(left.name, right.name),
      );

  // Listing reads carry no variant records, so promotions are the owner's product-level action/sale flags.
  const getPromotionItems = (): CatalogPromotionItem[] =>
    getProducts().flatMap((product) =>
      product.isSale || product.isAction
        ? [{ kind: product.isSale ? ("sale" as const) : ("action" as const), product }]
        : [],
    );

  const getProductById = (id: string): CatalogProduct | undefined => productsById.get(id);

  const getProductBySlug = (slug: string): CatalogProduct | undefined => productsBySlug.get(slug);

  return {
    getCategories,
    getCategoryById,
    getCategoryBySlug,
    getCategoryTrail,
    getChildCategories,
    getHomepageFeaturedProducts,
    getNewProducts,
    getProductById,
    getProductBySlug,
    getProducts,
    getPromotionItems,
    getSidebarCategories,
    toProductSummary: (product: CatalogProduct): CatalogProductSummary => {
      const summary: CatalogProductSummary = {
        categoryId: product.categoryId,
        currency: product.currency,
        description: product.description,
        featuredPosition: product.featuredPosition,
        hasVariants: product.variantSummary.count > 0,
        id: product.id,
        imageAlt: product.imageAlt,
        imageSrc: product.imageSrc,
        isAction: product.isAction,
        isNew: product.isNew,
        isRecommended: product.isRecommended,
        isSale: product.isSale,
        name: product.name,
        originalPriceMinor: product.originalPriceMinor,
        priceExcludingVatMinor: product.detail.priceTiers.find(
          (tier) => tier.priceMinor === product.priceMinor,
        )?.priceExcludingVatMinor,
        // Only a group of several variants has no single price; one variant is a concrete item.
        priceIsFrom: product.variantSummary.count > 1,
        priceMinor: product.priceMinor,
        sku: product.sku,
        slug: product.slug,
        stock: summarizeProductStock(product),
      };
      if (product.customerPrice !== undefined) {
        summary.customerPrice = product.customerPrice;
      }
      if (product.availabilityUnknown === true) {
        summary.availabilityUnknown = true;
      }
      if (product.priceUnavailableReason !== undefined && product.priceUnavailableReason !== "") {
        summary.priceUnavailableReason = product.priceUnavailableReason;
      }
      return summary;
    },
  };
};
