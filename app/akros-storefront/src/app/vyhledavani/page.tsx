import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { CatalogPagination } from "@/components/catalog-pagination";
import { ProductGrid } from "@/components/product-grid";
import type { ProductGridItem } from "@/components/product-grid";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { catalogPageNumber } from "@/lib/catalog-pagination";
import { buildVariantSelectionHref } from "@/lib/product-variant-links";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { getCatalogPage } from "@/ontos/catalog-server";
import { placeholdersLast, toSearchGridItem } from "@/ontos/search-suggestions";
import { readSearchVariantMatches } from "@/ontos/search-variants";

export const generateMetadata = async (): Promise<Metadata> => {
  const { search } = await getDictionary();
  return { title: search.results };
};
const productsPerPage = 24;

const SearchPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; q?: string }>;
}) => {
  const [{ page = "1", q = "" }, cs] = await Promise.all([searchParams, getDictionary()]);
  const requested = catalogPageNumber(page);
  const term = q.trim();
  let items: ProductGridItem[] = [];
  let itemCount = 0;
  let currentPage = 1;
  // OntOS searches the whole permitted catalog server-side and returns one page plus the total.
  if (term) {
    let listing = await getCatalogPage({ page: requested, pageSize: productsPerPage, q: term });
    const lastPage = Math.max(1, Math.ceil(listing.total / productsPerPage));
    if (requested > lastPage && listing.total > 0) {
      listing = await getCatalogPage({ page: lastPage, pageSize: productsPerPage, q: term });
    }
    // Kai's placeholder group "AKCE" matches almost every query: keep it, but after real goods.
    const { toProductSummary } = listing.model;
    const products = placeholdersLast(listing.products);
    const matches = await readSearchVariantMatches(products, term);
    // A single card on this page is not necessarily a unique match in the permitted catalog.
    if (listing.total === 1 && products.length === 1) {
      const [hit] = products;
      const match = matches.get(hit.id);
      if (match?.kind === "single" && match.variant.sku.trim() === term) {
        redirect(await marketHref(buildVariantSelectionHref(hit.slug, [match.variant.id])));
      }
    }
    items = products.map((product) =>
      toSearchGridItem(toProductSummary(product), term, cs, matches.get(product.id)),
    );
    itemCount = listing.total;
    currentPage = Math.min(requested, lastPage);
  }

  return (
    <StorefrontShell>
      <StorefrontBreadcrumbs
        items={[{ href: "/", label: cs.header.home }, { label: cs.search.results }]}
      />
      <section
        aria-labelledby="search-results-title"
        className="sf-section sf-product-listing-section"
      >
        <div className="sf-category-heading">
          <h1 id="search-results-title">{cs.search.results}</h1>
          {q && <p>{cs.search.query(q)}</p>}
        </div>
        {itemCount > 0 && items.length > 0 ? (
          <>
            <ProductGrid products={items} />
            <CatalogPagination
              currentPage={currentPage}
              itemCount={itemCount}
              pageSize={productsPerPage}
              pathname="/vyhledavani"
              searchParams={{ q }}
            />
          </>
        ) : (
          <p className="sf-empty-state">{cs.search.noResults}</p>
        )}
      </section>
    </StorefrontShell>
  );
};

export default SearchPage;
