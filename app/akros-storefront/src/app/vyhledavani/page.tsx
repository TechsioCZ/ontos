import { RefusedSession } from "@/components/refused-session";
import { CustomerPriceSection } from "@/components/customer-price-section";
import { renderOperation } from "@/ontos/render-operation";
import { toProductCard } from "@/ontos/catalog-model";
import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { CatalogPagination } from "@/components/catalog-pagination";
import { ProductGrid } from "@/components/product-grid";

import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { catalogPageNumber } from "@/lib/catalog-pagination";
import { buildVariantSelectionHref } from "@/lib/product-variant-links";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { readSearchPage, SEARCH_PAGE_SIZE } from "@/ontos/search-results";
import { placeholdersLast, toSearchGridItem } from "@/ontos/search-suggestions";
import { readSearchVariantMatches } from "@/ontos/search-variants";
import { SuggestionsUnavailableError } from "@/ontos/suggestion-index";

export const generateMetadata = async (): Promise<Metadata> => {
  const { search } = await getDictionary();
  return { title: search.results };
};

/** `null` while there is no catalogue to search: the page then says so instead of claiming no hits. */
const readHits = async (term: string, requested: number) => {
  try {
    return await readSearchPage(term, requested, renderOperation());
  } catch (error) {
    if (SuggestionsUnavailableError.is(error)) {
      return null;
    }
    throw error;
  }
};

const SearchPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; q?: string }>;
}) => {
  const [{ page = "1", q = "" }, cs] = await Promise.all([searchParams, getDictionary()]);
  const requested = catalogPageNumber(page);
  const term = q.trim();
  const result = term ? await readHits(term, requested) : null;
  // A single card on this page is not necessarily a unique match in the permitted catalog.
  if (result?.hits.total === 1 && result.hits.products.length === 1) {
    const [hit] = result.hits.products;
    const matches = await readSearchVariantMatches([hit], term);
    const match = matches.get(hit.id);
    if (match?.kind === "single" && match.variant.sku.trim() === term) {
      redirect(await marketHref(buildVariantSelectionHref(hit.slug, [match.variant.id])));
    }
  }
  const renderResults = async () => {
    if (term && !result) {
      return (
        <p className="sf-empty-state">
          <output>{cs.search.unavailable}</output>
        </p>
      );
    }
    if (!result || result.hits.products.length === 0) {
      return <p className="sf-empty-state">{cs.search.noResults}</p>;
    }
    const priced = await result.readCards();
    const products = placeholdersLast(priced.products);
    const matches = await readSearchVariantMatches(products, term);
    const items = products.map((product) =>
      toSearchGridItem(toProductCard(product), result.readAs, cs, matches.get(product.id)),
    );
    return (
      <>
        <RefusedSession refused={priced.sessionRefused} />
        <ProductGrid products={items} />
        <CatalogPagination
          currentPage={result.hits.page}
          itemCount={priced.total}
          pageSize={SEARCH_PAGE_SIZE}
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
          {result?.corrected !== undefined && <p>{cs.search.corrected(result.corrected)}</p>}
        </div>
        <CustomerPriceSection label={cs.product.priceLoading}>
          {renderResults()}
        </CustomerPriceSection>
      </section>
    </StorefrontShell>
  );
};

export default SearchPage;
