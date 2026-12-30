import { CustomerPriceSection } from "@/components/customer-price-section";
import { withCustomerPrices } from "@/ontos/customer-prices";
import { renderOperation } from "@/ontos/render-operation";
import { createCatalog } from "@/ontos/catalog-model";
import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { CatalogPagination } from "@/components/catalog-pagination";
import { ProductGrid } from "@/components/product-grid";

import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { catalogPageNumber } from "@/lib/catalog-pagination";
import { buildVariantSelectionHref } from "@/lib/product-variant-links";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { readProducts } from "@/ontos/catalog-server";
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
  const read = async (pageNumber: number) =>
    await readProducts({ page: pageNumber, pageSize: productsPerPage, q: term }, "card", false, {
      shared: true,
    });
  let listing = term ? await read(requested) : undefined;
  // OntOS searches the whole permitted catalog server-side and returns one page plus the total.
  if (listing !== undefined) {
    const lastPage = Math.max(1, Math.ceil(listing.total / productsPerPage));
    if (requested > lastPage && listing.total > 0) {
      listing = await read(lastPage);
    }
    const { products } = listing;
    // A single card on this page is not necessarily a unique match in the permitted catalog.
    if (listing.total === 1 && products.length === 1) {
      const matches = await readSearchVariantMatches(products, term);
      const [hit] = products;
      const match = matches.get(hit.id);
      if (match?.kind === "single" && match.variant.sku.trim() === term) {
        redirect(await marketHref(buildVariantSelectionHref(hit.slug, [match.variant.id])));
      }
    }
  }
  const renderResults = async () => {
    if (!listing || listing.total === 0) {
      return <p className="sf-empty-state">{cs.search.noResults}</p>;
    }
    const priced = await withCustomerPrices(listing, renderOperation());
    const { toProductSummary } = createCatalog(priced, { categories: [] });
    const products = placeholdersLast(priced.products);
    const matches = await readSearchVariantMatches(products, term);
    const items = products.map((product) =>
      toSearchGridItem(toProductSummary(product), term, cs, matches.get(product.id)),
    );
    const itemCount = listing.total;
    const currentPage = Math.min(requested, Math.ceil(itemCount / productsPerPage));
    if (items.length === 0) {
      return <p className="sf-empty-state">{cs.search.noResults}</p>;
    }
    return (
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
    );
  };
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
        <CustomerPriceSection label={cs.product.priceLoading}>
          {renderResults()}
        </CustomerPriceSection>
      </section>
    </StorefrontShell>
  );
};

export default SearchPage;
