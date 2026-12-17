import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { CategoryGrid } from "@/components/category-grid";
import { CategoryFilters } from "@/components/category-filters";
import { parseCategoryFilters, categoryFilterParams } from "@/ontos/category-filters";
import type { CategoryFilters as Filters, CategoryQuery } from "@/ontos/category-filters";
import { CatalogPagination } from "@/components/catalog-pagination";
import { ProductGrid } from "@/components/product-grid";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { CategoryBranch } from "@/ontos/category-branch";
import { getDictionary } from "@/ontos/active-market";
import { CATEGORY_PAGE_SIZE, getCatalog, getCategoryListing } from "@/ontos/catalog-server";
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

export const generateMetadata = async ({ params }: CategoryPageProps): Promise<Metadata> => {
  const { slug } = await params;
  const [catalog, cs] = await Promise.all([getCatalog(slug), getDictionary()]);
  const category = catalog.getCategoryBySlug(slug);
  if (category === undefined) {
    return { title: cs.catalog.title };
  }
  const alternates =
    category.alternateSlugs === undefined
      ? undefined
      : await localizedAlternates(categoryPath, category.alternateSlugs);
  return alternates === undefined ? { title: category.name } : { alternates, title: category.name };
};

const listingOptions = (categorySlug: string, filters: Filters): CatalogQuery => {
  const query: CatalogQuery = { categorySlug, pageSize: productsPerPage, sort: filters.sort };
  if (filters.q !== "") {
    query.q = filters.q;
  }
  if (filters.minMinor !== undefined) {
    query.minMinor = filters.minMinor;
  }
  if (filters.maxMinor !== undefined) {
    query.maxMinor = filters.maxMinor;
  }
  if (filters.availability !== "") {
    query.availability = filters.availability;
  }
  return query;
};

const CategoryPage = async ({ params, searchParams }: CategoryPageProps) => {
  const [{ slug }, query, cs] = await Promise.all([params, searchParams, getDictionary()]);
  const filters = parseCategoryFilters(query);
  const requested = catalogPageNumber(String(query.page ?? "1"));
  const filtersActive = [filters.q, filters.min, filters.max, filters.availability].some(
    (value) => value !== "",
  );
  // OntOS filters, sorts and pages the whole permitted category server-side (descendants included).
  const listingQuery = listingOptions(slug, filters);
  // Homepage cards (recommendations) + the navigation tree with this category's content and child images,
  // read together with the listing (the unfiltered first page arrives with the tree in one owner read).
  const [
    {
      getCategoryBySlug,
      getCategoryTrail,
      getChildCategories,
      getHomepageFeaturedProducts,
      toProductSummary,
    },
    firstListing,
  ] = await Promise.all([
    getCatalog(slug),
    getCategoryListing({ ...listingQuery, page: requested }),
  ]);
  const category = getCategoryBySlug(slug);
  if (!category) {
    notFound();
  }
  await redirectToShownSlug(slug, category.slug, categoryPath, searchOf(query));
  const description = categoryDescription(category.description);
  // The staff-edited page heading and long text; the name stays the navigation label.
  const heading = category.heading?.trim() ?? "";
  const longDescription = (categoryDescription(category.longDescription) ?? "")
    .split(/\n\s*\n/u)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);

  const childCategories = getChildCategories(category.id);
  const hasVisualChildCategories =
    childCategories.length > 0 &&
    childCategories.every(
      (childCategory) => Boolean(childCategory.imageSrc) && Boolean(childCategory.imageAlt),
    );
  let listing = firstListing;
  const lastPage = Math.max(1, Math.ceil(listing.total / productsPerPage));
  if (requested > lastPage && listing.total > 0) {
    listing = await getCategoryListing({ ...listingQuery, page: lastPage });
  }
  const { products, total: itemCount } = listing;
  const currentPage = Math.min(requested, lastPage);
  const excludedIds = new Set(products.map((product) => product.id));
  const recommendations = getHomepageFeaturedProducts().filter(
    (product) => !excludedIds.has(product.id),
  );
  const breadcrumbItems = [
    { href: "/", label: cs.header.home },
    ...getCategoryTrail(category).map((item, index, trail) => ({
      href: index === trail.length - 1 ? undefined : `/kategorie/${item.slug}`,
      label: item.name,
    })),
  ];

  const page = (
    <StorefrontShell activeCategorySlug={category.slug}>
      <StorefrontBreadcrumbs items={breadcrumbItems} />
      <section aria-labelledby="category-title" className="sf-section sf-product-listing-section">
        <div className="sf-category-heading sf-category-heading--centered">
          <h1 id="category-title">{heading === "" ? category.name : heading}</h1>
          {description !== undefined && <p>{description}</p>}
        </div>
        {hasVisualChildCategories && <CategoryGrid categories={childCategories} dictionary={cs} />}
      </section>

      <CategoryFilters
        count={itemCount}
        filters={filters}
        key={JSON.stringify(filters)}
        pathname={`/kategorie/${category.slug}`}
      />
      {itemCount > 0 && products.length > 0 ? (
        <section
          aria-label={`Produkty: ${category.name}`}
          className="sf-section sf-product-listing-section"
        >
          <ProductGrid products={products.map(toProductSummary)} />
          <CatalogPagination
            currentPage={currentPage}
            itemCount={itemCount}
            pageSize={productsPerPage}
            pathname={`/kategorie/${category.slug}`}
            searchParams={categoryFilterParams(filters)}
          />
        </section>
      ) : (
        <p className="sf-empty-state">
          {filtersActive ? cs.catalog.noFilteredProducts : cs.catalog.emptyCategory}
        </p>
      )}

      {longDescription.length > 0 && (
        <section aria-label={category.name} className="sf-section sf-category-description">
          {longDescription.map((paragraph) => (
            <p key={paragraph}>{paragraph}</p>
          ))}
        </section>
      )}

      {recommendations.length > 0 && (
        <section
          aria-labelledby="recommendations-title"
          className="sf-section sf-product-listing-section"
        >
          <h2 id="recommendations-title">{cs.catalog.recommendations}</h2>
          <ProductGrid products={recommendations.slice(0, 4).map(toProductSummary)} />
        </section>
      )}
    </StorefrontShell>
  );
  // The browser navigation gets only this category branch, not the whole tree.
  return <CategoryBranch activeSlug={category.slug}>{page}</CategoryBranch>;
};

export default CategoryPage;
