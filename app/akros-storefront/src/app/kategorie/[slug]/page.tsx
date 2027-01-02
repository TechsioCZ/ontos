import { RefusedSession } from "@/components/refused-session";
import { CustomerPriceSection } from "@/components/customer-price-section";
import { cache, Suspense } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { CategoryGrid, FIRST_VIEW_CATEGORIES } from "@/components/category-grid";
import { CategoryFilters } from "@/components/category-filters";
import { parseCategoryFilters, categoryFilterParams } from "@/ontos/category-filters";
import type { CategoryFilters as Filters, CategoryQuery } from "@/ontos/category-filters";
import { CatalogPagination } from "@/components/catalog-pagination";
import { PrimaryLinkButton } from "@/components/primary-link-button";
import { ProductGrid } from "@/components/product-grid";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { CategoryBranch } from "@/ontos/category-branch";
import { toProductCard } from "@/ontos/catalog-model";
import { requestChannel } from "@/ontos/channel";
import { getDictionary, getStoreLocale } from "@/ontos/active-market";
import { brandLocale, getBrand } from "@/brand";
import {
  automaticCategorySeo,
  effectiveSeo,
} from "@app/merchandise-storefront-contracts/storefront-seo";
import {
  CATEGORY_PAGE_SIZE,
  readFeaturedSelection,
  getCategoryModel,
  getCategoryListing,
  getNavigationModel,
} from "@/ontos/catalog-server";
import { renderOperation } from "@/ontos/render-operation";
import { withCustomerPrices } from "@/ontos/customer-prices";
import type { CatalogQuery } from "@/ontos/catalog-server";

import { catalogPageNumber } from "@/lib/catalog-pagination";
import { categoryDescription } from "@/lib/category-presentation";
import { localizedAlternates, redirectToShownSlug, searchOf } from "@/ontos/localized-pages";

const categoryPath = (slug: string) => `/kategorie/${slug}`;

interface CategoryPageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<CategoryQuery>;
}

const productsPerPage = CATEGORY_PAGE_SIZE;

const listingOptions = (categorySlug: string, filters: Filters): CatalogQuery => {
  const query: CatalogQuery = { categorySlug, pageSize: productsPerPage, sort: "name" };
  if (filters.q !== "") {
    query.q = filters.q;
  }
  return query;
};

/** The listing page a request gets: past the end it is the last one. Metadata and page share the read. */
const readListing = cache(async (categorySlug: string, q: string, requested: number) => {
  // OntOS filters, sorts and pages the whole permitted category server-side (descendants included).
  const listingQuery = listingOptions(categorySlug, { q });
  let listing = await getCategoryListing({ ...listingQuery, page: requested }, { shared: true });
  const lastPage = Math.max(1, Math.ceil(listing.total / productsPerPage));
  if (requested > lastPage && listing.total > 0) {
    listing = await getCategoryListing({ ...listingQuery, page: lastPage }, { shared: true });
  }
  return { currentPage: Math.min(requested, lastPage), itemCount: listing.total, listing };
});

/** The shared navigation holds exactly the categories with products, their own or their subcategories'. */
const hasProducts = async (categoryId: string) => {
  const stocked = await getCategoryModel("");
  return stocked.getCategoryById(categoryId) !== undefined;
};

export const generateMetadata = async ({
  params,
  searchParams,
}: CategoryPageProps): Promise<Metadata> => {
  const [{ slug }, query, cs] = await Promise.all([params, searchParams, getDictionary()]);
  const catalog = await getNavigationModel(slug);
  const category = catalog.getCategoryBySlug(slug);
  if (category === undefined) {
    return { title: cs.catalog.title };
  }
  // Each page of the listing holds other products, so it is its own canonical; a filtered one is the category's.
  const requested = catalogPageNumber(String(query.page ?? "1"));
  const { currentPage } =
    requested > 1 && parseCategoryFilters(query).q === ""
      ? await readListing(slug, "", requested)
      : { currentPage: 1 };
  const suffix = currentPage > 1 ? `?page=${currentPage}` : "";
  const alternates =
    category.alternateSlugs === undefined
      ? undefined
      : await localizedAlternates(
          (categorySlug) => `${categoryPath(categorySlug)}${suffix}`,
          category.alternateSlugs,
        );
  const brand = getBrand();
  // The navigation tree carries no texts below its main categories: the category's own read, which the page makes too, does.
  const content = category.seoDescription === undefined ? await getCategoryModel(slug) : catalog;
  const automatic = automaticCategorySeo(
    {
      children: catalog.getChildCategories(category.id).map(({ name }) => name),
      description: categoryDescription(content.getCategoryBySlug(slug)?.description),
      name: category.name,
      parents: catalog
        .getCategoryTrail(category)
        .slice(0, -1)
        .map(({ name }) => name),
    },
    brand.id === "akros",
    brand.metadata.description[brandLocale(await getStoreLocale())],
  );
  const seo = effectiveSeo(category, automatic);
  const indexed = await hasProducts(category.id);
  return {
    ...(alternates !== undefined && { alternates }),
    ...(!indexed && { robots: { follow: true, index: false } }),
    ...seo,
  };
};

/** In place of the listing of a category without products: the way on, to its nearest ancestor that has some. */
const EmptyCategory = async ({ slug }: { slug: string }) => {
  const [cs, navigation, stocked] = await Promise.all([
    getDictionary(),
    getNavigationModel(slug),
    getCategoryModel(""),
  ]);
  const category = navigation.getCategoryBySlug(slug);
  const ancestors = category ? navigation.getCategoryTrail(category).slice(0, -1) : [];
  const target = ancestors.findLast(({ id }) => stocked.getCategoryById(id) !== undefined);
  return (
    <div className="sf-empty-state grid justify-items-start gap-4" data-testid="empty-category">
      <p className="m-0">{cs.catalog.emptyCategory}</p>
      <PrimaryLinkButton href={target ? categoryPath(target.slug) : "/"}>
        {target ? cs.catalog.continueToCategory(target.name) : cs.errorPages.backHome}
      </PrimaryLinkButton>
    </div>
  );
};

const CategoryPage = async ({ params, searchParams }: CategoryPageProps) => {
  const [{ slug }, query, cs, channel] = await Promise.all([
    params,
    searchParams,
    getDictionary(),
    requestChannel(),
  ]);
  const filters = parseCategoryFilters(query);
  const requested = catalogPageNumber(String(query.page ?? "1"));
  const filtersActive = filters.q !== "";
  const listingResult = Promise.allSettled([readListing(slug, filters.q, requested)]);
  const featuredRead = Promise.allSettled([readFeaturedSelection(renderOperation())]);
  // The warmed navigation tree proves the slug and supplies breadcrumbs. The first cold
  // card/content read is already running; it need not hold back the shell or navigation.
  const navigation = await getNavigationModel(slug);
  const node = navigation.getCategoryBySlug(slug);
  if (!node) {
    notFound();
  }
  await redirectToShownSlug(slug, node.slug, categoryPath, searchOf(query));
  const content = async () => {
    const { getCategoryBySlug, getChildCategories } = await getCategoryModel(slug);
    const category = getCategoryBySlug(slug);
    if (!category) {
      notFound();
    }
    const description = categoryDescription(category.description);
    // The staff-edited page heading and long text; the name stays the navigation label.
    const heading = category.heading?.trim() ?? "";
    const longDescription = (categoryDescription(category.longDescription) ?? "")
      .split(/\n\s*\n/u)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean);

    const childCategories = getChildCategories(category.id);
    const renderListing = async () => {
      const [result] = await listingResult;
      if (result.status === "rejected") {
        throw result.reason;
      }
      const { currentPage, itemCount, listing } = result.value;
      // No search either: there is nothing to search in.
      if (itemCount === 0 && (!filtersActive || !(await hasProducts(node.id)))) {
        return <EmptyCategory slug={slug} />;
      }
      const { products, sessionRefused } = await withCustomerPrices(listing, renderOperation());
      return (
        <CategoryFilters
          count={itemCount}
          filters={filters}
          pathname={`/kategorie/${category.slug}`}
        >
          <RefusedSession refused={sessionRefused} />
          {itemCount > 0 && products.length > 0 ? (
            <section
              aria-label={`Produkty: ${category.name}`}
              className="sf-section sf-product-listing-section"
            >
              <ProductGrid
                belowFold={childCategories.length > FIRST_VIEW_CATEGORIES}
                products={products.map(toProductCard)}
              />
              <CatalogPagination
                currentPage={currentPage}
                itemCount={itemCount}
                pageSize={productsPerPage}
                pathname={`/kategorie/${category.slug}`}
                searchParams={categoryFilterParams(filters)}
              />
            </section>
          ) : (
            <p className="sf-empty-state">{cs.catalog.noFilteredProducts}</p>
          )}
        </CategoryFilters>
      );
    };
    const renderRecommendations = async () => {
      const [[result], [featured]] = await Promise.all([listingResult, featuredRead]);
      if (result.status === "rejected" || featured.status === "rejected") {
        return null;
      }
      const excludedIds = new Set(result.value.listing.products.map(({ id }) => id));
      const selected = featured.value.products.filter(({ id }) => !excludedIds.has(id)).slice(0, 4);
      const priced = await withCustomerPrices(
        { ...featured.value, products: selected },
        renderOperation(),
      ).catch(() => null);
      if (!priced) {
        return null;
      }
      const { products: recommendations } = priced;
      return (
        recommendations.length > 0 && (
          <section
            aria-labelledby="recommendations-title"
            className="sf-section sf-product-listing-section"
          >
            <h2 id="recommendations-title">{cs.catalog.recommendations}</h2>
            <ProductGrid belowFold products={recommendations.map(toProductCard)} />
          </section>
        )
      );
    };
    return (
      <>
        <section aria-labelledby="category-title" className="sf-section sf-product-listing-section">
          <div className="sf-category-heading sf-category-heading--centered">
            <h1 id="category-title">{heading === "" ? category.name : heading}</h1>
            {description !== undefined && <p>{description}</p>}
          </div>
          <CategoryGrid business={channel === "B2B"} categories={childCategories} dictionary={cs} />
        </section>

        <CustomerPriceSection label={cs.product.priceLoading}>
          {renderListing()}
        </CustomerPriceSection>
        {longDescription.length > 0 && (
          <section aria-label={category.name} className="sf-section sf-category-description">
            {longDescription.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </section>
        )}

        <Suspense
          fallback={
            <div aria-busy="true" className="min-h-96">
              {cs.catalog.recommendations}
            </div>
          }
        >
          {renderRecommendations()}
        </Suspense>
      </>
    );
  };
  const breadcrumbItems = [
    { href: "/", label: cs.header.home },
    ...navigation.getCategoryTrail(node).map((item, index, trail) => ({
      href: index === trail.length - 1 ? undefined : `/kategorie/${item.slug}`,
      label: item.name,
    })),
  ];

  return (
    <CategoryBranch activeSlug={node.slug}>
      <StorefrontShell activeCategorySlug={node.slug}>
        <StorefrontBreadcrumbs items={breadcrumbItems} />
        <Suspense
          fallback={
            <section aria-busy="true" className="sf-section sf-product-listing-section min-h-96">
              <div className="sf-category-heading sf-category-heading--centered">
                <h1>{node.name}</h1>
              </div>
            </section>
          }
        >
          {content()}
        </Suspense>
      </StorefrontShell>
    </CategoryBranch>
  );
};

export default CategoryPage;
