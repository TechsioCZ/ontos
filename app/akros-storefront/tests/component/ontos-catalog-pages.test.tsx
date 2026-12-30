import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { Window } from "happy-dom";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { prerender } from "react-dom/static.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { getURLFromRedirectError } from "next/dist/client/components/redirect";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";

import CategoryPage from "@/app/kategorie/[slug]/page";
import SearchPage from "@/app/vyhledavani/page";
import { CartProvider } from "@/features/cart/cart-provider";
import type { CatalogQuery } from "@/ontos/catalog-server";
import type { CatalogProduct, CatalogProductVariant } from "@/ontos/catalog-types";
import {
  fixtureCatalog,
  fixtureCategories,
  fixtureCategoryProducts,
} from "../support/catalog-fixture";
import { serveHttp } from "../support/http";
import { TEST_ACCESS_TOKEN, ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { nextRequest } from "../support/next-request";
import { StorefrontProviders } from "../support/storefront";

/** Owner wire data, deliberately passed through the real catalog projection and loaders. */
const ownerOffer = (variant: CatalogProductVariant) => ({
  availability: "IN_STOCK",
  currency: "CZK",
  grossPriceMinor: variant.priceMinor,
  id: variant.id,
  imageSrc: variant.imageSrc,
  minimumQuantity: variant.minimumQuantity,
  name: variant.label,
  packageQuantity: variant.packageQuantity,
  priceMinor:
    variant.priceTiers.find((tier) => tier.priceMinor === variant.priceMinor)
      ?.priceExcludingVatMinor ?? variant.priceMinor,
  sku: variant.sku,
  stockOnHand: variant.stockCount,
  unit: variant.unit,
});
const ownerProduct = (product: CatalogProduct) => ({
  availability: "IN_STOCK",
  categoryId: product.categoryId,
  currency: product.currency,
  currentPriceMinor: product.priceMinor,
  grossPriceMinor: product.priceMinor,
  id: product.id,
  imageAlt: product.imageAlt,
  imageSrc: product.imageSrc,
  name: product.name,
  sku: product.sku,
  slug: product.slug,
  stockOnHand: product.stockCount,
  unit: product.unit,
  variantSummary: product.variantSummary,
});
const categoryProducts = fixtureCategoryProducts("srouby").slice(0, 3);
const listingPage = (total: number) => ({
  homepageFeaturedProductIds: [],
  page: 2,
  pageSize: 24,
  products: categoryProducts.map(ownerProduct),
  revision: 1,
  total,
});

type OwnerQuery = CatalogQuery & {
  fields?: string;
  includeCategories?: boolean;
  includeCategoryContent?: boolean;
  mode?: string;
};
let answerListing: (query: OwnerQuery) => ReturnType<typeof listingPage>;
let network: Awaited<ReturnType<typeof serveHttp>>;
let request: ReturnType<typeof nextRequest>;
const listingQueries: OwnerQuery[] = [];
const browsers: Window[] = [];

beforeEach(async () => {
  listingQueries.length = 0;
  answerListing = () => listingPage(100);
  network = await serveHttp(
    ownerDouble(async (owner) => {
      assert.equal(owner.authorization, `Bearer ${TEST_ACCESS_TOKEN}`);
      // The read as JSON, as the owner parses it.
      const body: { audience: string; query: { view?: { storefrontCatalog?: OwnerQuery } } } =
        await Response.json({ audience: owner.owner, query: owner.query }).json();
      const result = (() => {
        if (body.audience === "commerce-market-catalog") {
          return activeMarketCatalog;
        }
        assert.equal(body.audience, "merchandise");
        const query = body.query.view?.storefrontCatalog;
        if (!query) {
          throw new Error("Missing storefront catalog query");
        }
        if (query.mode === "categories") {
          return { categories: fixtureCategories };
        }
        if (query.includeCategoryContent === true) {
          return { ...listingPage(100), categories: fixtureCategories };
        }
        if (query.featured === true) {
          return { ...listingPage(0), products: [] };
        }
        listingQueries.push(query);
        return answerListing(query);
      })();
      return Response.json(
        body.audience === "merchandise" ? { ...result, market: catalogMarket } : result,
      );
    }),
  );
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  request = nextRequest(`${network.origin}/cs`, { headers: { "x-akros-market-locale": "cs" } });
});
afterEach(async () => {
  try {
    await request.close();
  } finally {
    await network.close();
    rstest.unstubAllEnvs();
    await Promise.all(browsers.splice(0).map((browser) => browser.happyDOM.close()));
  }
});

/** React's public server renderer awaits the real async page and its async children. */
const renderPage = async (page: () => Promise<ReactNode>) =>
  await request.run(async () => {
    const { default: singletonRouter } = await import("next/router");
    const appRouter = adaptForAppRouterInstance(singletonRouter);
    const content = await page();
    const errors: unknown[] = [];
    // DOMParser cannot run React’s stream reveal scripts. Assert the fully resolved HTML.
    const { prelude } = await prerender(
      <AppRouterContext.Provider value={appRouter}>
        <StorefrontProviders>
          <CartProvider storage={null}>{content}</CartProvider>
        </StorefrontProviders>
      </AppRouterContext.Provider>,
      {
        onError: (error) => {
          errors.push(error);
        },
        progressiveChunkSize: Number.MAX_SAFE_INTEGER,
      },
    );

    const html = await new Response(prelude).text();
    if (errors.length) {
      throw new AggregateError(errors, "Catalog server render failed");
    }
    await network.idle();
    const browser = new Window();
    browsers.push(browser);
    return new browser.DOMParser().parseFromString(html, "text/html");
  });

describe("OntOS category and search pages", () => {
  it("shows the requested category page for a search in default name order", async () => {
    const document = await renderPage(() =>
      CategoryPage({
        params: Promise.resolve({ slug: "srouby" }),
        searchParams: Promise.resolve({ page: "2", q: "DIN" }),
      }),
    );
    expect(listingQueries).toContainEqual({
      categorySlug: "srouby",
      fields: "card",
      includeCategories: false,
      marketId: catalogMarket.marketId,
      page: 2,
      pageSize: 24,
      q: "DIN",
      sort: "name",
      storefrontAppId: "akros-storefront",
    });
    expect(document.querySelector("main h1")?.textContent).toMatch(/Šrouby/iu);
    expect(document.querySelectorAll("main article").length).toBeGreaterThanOrEqual(3);
  });
  it("re-reads the last page when the requested page is past the end", async () => {
    answerListing = (query) => ({
      ...listingPage(30),
      products: query.page === 9 ? [] : categoryProducts.map(ownerProduct),
    });
    await renderPage(() =>
      CategoryPage({
        params: Promise.resolve({ slug: "srouby" }),
        searchParams: Promise.resolve({ page: "9" }),
      }),
    );
    expect(listingQueries.map(({ page }) => page)).toEqual([9, 2]);
  });
  it("renders an empty listing when OntOS finds nothing for active filters", async () => {
    answerListing = () => ({ ...listingPage(0), products: [] });
    const document = await renderPage(() =>
      CategoryPage({
        params: Promise.resolve({ slug: "srouby" }),
        searchParams: Promise.resolve({ q: "neexistuje" }),
      }),
    );
    expect(document.querySelector("main")?.textContent).toContain(
      "Nenalezeny žádné produkty. Upravte nebo vymažte filtry.",
    );
    expect(document.querySelector("main article")).toBeNull();
  });
  it("searches through OntOS and skips the read for an empty query", async () => {
    answerListing = () => ({
      ...listingPage(100),
      products: categoryProducts.map((product) => {
        const searchMatch = { kind: "product" };
        if (product.variantSummary.count === 1) {
          const variant = product.detail.variants.find((item) => item.priceMinor > 0);
          assert.ok(variant, "Single-variant fixture must include a priced variant");
          return {
            ...ownerProduct(product),
            searchMatch: { ...searchMatch, onlyVariant: ownerOffer(variant) },
          };
        }
        return { ...ownerProduct(product), searchMatch };
      }),
    });
    const document = await renderPage(() =>
      SearchPage({ searchParams: Promise.resolve({ page: "2", q: " šroub " }) }),
    );
    expect(listingQueries).toContainEqual({
      fields: "card",
      includeCategories: false,
      marketId: catalogMarket.marketId,
      page: 2,
      pageSize: 24,
      q: "šroub",
      storefrontAppId: "akros-storefront",
    });
    expect(document.querySelectorAll("main article").length).toBeGreaterThanOrEqual(3);
    const readsBeforeEmpty = network.requests.length;
    const queriesBeforeEmpty = listingQueries.length;
    await renderPage(() => SearchPage({ searchParams: Promise.resolve({ q: "  " }) }));
    expect(listingQueries).toHaveLength(queriesBeforeEmpty);
    expect(network.requests).toHaveLength(readsBeforeEmpty);
  });
  it("opens a confirmed exact SKU directly in its market, without selecting a suggestion", async () => {
    const product = fixtureCatalog.getProductBySlug(
      "matice-nytovaci-se-zapustnou-hlavou-an-1972-a2",
    );
    assert.ok(product);
    const variant = product.detail.variants.find((item) => item.id === "item-9025");
    assert.ok(variant);
    const hit = {
      ...ownerProduct(product),
      searchMatch: { kind: "single", variant: ownerOffer(variant) },
    };
    answerListing = () => ({ ...listingPage(1), page: 1, products: [hit] });
    const search = () => SearchPage({ searchParams: Promise.resolve({ q: ` ${variant.sku} ` }) });
    await assert.rejects(
      () => renderPage(search),
      (error) =>
        isRedirectError(error) &&
        getURLFromRedirectError(error) ===
          `/cs/produkt/${product.slug}?variantIds=item-9025#product-variants`,
    );
    // A one-card final page is not a unique result; use a different code for the second search.
    const other = product.detail.variants.find((item) => item.sku !== variant.sku);
    assert.ok(other);
    answerListing = () => ({
      ...listingPage(25),
      products: [{ ...hit, searchMatch: { kind: "single", variant: ownerOffer(other) } }],
    });
    const document = await renderPage(() =>
      SearchPage({ searchParams: Promise.resolve({ page: "2", q: other.sku }) }),
    );
    expect(document.querySelectorAll("article")).toHaveLength(1);
  });
  it("keeps the result cards for partial codes and multi-variant searches", async () => {
    const exact = fixtureCatalog.getProductBySlug("matice-nytovaci-se-zapustnou-hlavou-an-1972-a2");
    const shared = fixtureCatalog.getProductBySlug("dvojniply-typ-310-mat-1-4404");
    assert.ok(exact, "Exact-hit product fixture must exist");
    assert.ok(shared, "Shared-hit product fixture must exist");
    const variant = exact.detail.variants.find((item) => item.id === "item-9025");
    assert.ok(variant, "Exact-hit variant fixture must exist");
    const renderSearchCard = async (
      query: string,
      product: CatalogProduct,
      searchMatch:
        | { kind: "single"; variant: ReturnType<typeof ownerOffer> }
        | { count: number; kind: "multiple" },
    ) => {
      answerListing = () => ({
        ...listingPage(1),
        page: 1,
        products: [{ ...ownerProduct(product), searchMatch }],
      });
      const document = await renderPage(() =>
        SearchPage({ searchParams: Promise.resolve({ q: query }) }),
      );
      const card = document.querySelector("article");
      assert.ok(card, "Search fixture must render a product card");
      return card;
    };
    const exactCard = await renderSearchCard(variant.sku.slice(0, -1), exact, {
      kind: "single",
      variant: ownerOffer(variant),
    });
    const sharedCard = await renderSearchCard("3dn31028000000025", shared, {
      count: 2,
      kind: "multiple",
    });
    expect(exactCard.querySelector("a")?.getAttribute("href")).toBe(
      `/cs/produkt/${exact.slug}?variantIds=item-9025#product-variants`,
    );
    expect(sharedCard.querySelector("a")?.getAttribute("href")).toBe(
      `/cs/produkt/${shared.slug}?variant=3dn31028000000025#product-variants`,
    );
  });
});
