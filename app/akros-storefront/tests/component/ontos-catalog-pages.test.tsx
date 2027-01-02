import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { Window } from "happy-dom";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { prerender } from "react-dom/static.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";

import CategoryPage, { generateMetadata } from "@/app/kategorie/[slug]/page";
import { CartProvider } from "@/features/cart/cart-provider";
import type { CatalogQuery } from "@/ontos/catalog-server";
import type { CatalogProduct } from "@/ontos/catalog-types";
import { fixtureCategories, fixtureCategoryProducts } from "../support/catalog-fixture";
import { serveHttp } from "../support/http";
import { TEST_ACCESS_TOKEN, ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { nextRequest } from "../support/next-request";
import { StorefrontProviders } from "../support/storefront";

/** Owner wire data, deliberately passed through the real catalog projection and loaders. */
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

let listingOutage = false;
/** The categories the navigation leaves out, as none of their products is listed. */
let withoutProducts: ReadonlySet<string> = new Set();
const slugsOf = (document: Awaited<ReturnType<typeof renderPage>>, selector: string) =>
  Array.from(document.querySelectorAll(selector), (link) => link.getAttribute("href"));

beforeEach(async () => {
  listingQueries.length = 0;
  listingOutage = false;
  withoutProducts = new Set();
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
          return { categories: fixtureCategories.filter(({ slug }) => !withoutProducts.has(slug)) };
        }
        if (query.includeCategoryContent === true) {
          if (query.categorySlug !== undefined && withoutProducts.has(query.categorySlug)) {
            return { ...listingPage(0), categories: fixtureCategories, products: [] };
          }
          return { ...listingPage(100), categories: fixtureCategories };
        }
        if (query.featured === true) {
          return { ...listingPage(0), products: [] };
        }
        listingQueries.push(query);
        return answerListing(query);
      })();
      if (listingOutage && listingQueries.length > 0) {
        return Response.json({ code: "unavailable" }, { status: 500 });
      }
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

const hangerBolts = (query: { q?: string } = {}) => ({
  params: Promise.resolve({ slug: "srouby-zavesne" }),
  searchParams: Promise.resolve(query),
});

describe("OntOS category pages", () => {
  it.each([
    { canonical: "/cs/kategorie/srouby", query: {} },
    { canonical: "/cs/kategorie/srouby", query: { page: "1" } },
    { canonical: "/cs/kategorie/srouby?page=2", query: { page: "2" } },
    // 100 products make five pages: past the end the listing shows the last one.
    { canonical: "/cs/kategorie/srouby?page=5", query: { page: "5" } },
    { canonical: "/cs/kategorie/srouby?page=5", query: { page: "999999" } },
    { canonical: "/cs/kategorie/srouby", query: { page: "2", q: "DIN" } },
  ])("names $canonical canonical for $query", async ({ canonical, query }) => {
    const metadata = await request.run(
      async () =>
        await generateMetadata({
          params: Promise.resolve({ slug: "srouby" }),
          searchParams: Promise.resolve(query),
        }),
    );
    expect(metadata.alternates?.canonical).toBe(canonical);
  });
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
    // The subcategories open the page: their photos load first, the products below them on scrolling.
    const loading = (selector: string) =>
      Array.from(document.querySelectorAll(selector), (image) => image.getAttribute("loading"));
    expect(loading(".sf-category-card img").slice(0, 4)).toEqual(
      Array.from({ length: 4 }, () => "eager"),
    );
    expect(new Set(loading("main article img"))).toEqual(new Set(["lazy"]));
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
  it.each([
    {
      empty: ["srouby-s-metrickym-zavitem", "srouby-zavesne"],
      href: "/cs/kategorie/srouby",
      label: "Pokračovat do kategorie Šrouby",
      name: "its nearest ancestor with products",
      query: {},
    },
    {
      empty: ["srouby-s-metrickym-zavitem", "srouby-zavesne"],
      href: "/cs/kategorie/srouby",
      label: "Pokračovat do kategorie Šrouby",
      name: "that ancestor from a search in it too",
      query: { q: "DIN" },
    },
    {
      empty: [
        "nerezovy-spojovaci-material",
        "srouby",
        "srouby-s-metrickym-zavitem",
        "srouby-zavesne",
      ],
      href: "/cs",
      label: "Zpět na hlavní stránku",
      name: "the homepage without such an ancestor",
      query: {},
    },
  ])("leads from a category without products to $name", async ({ empty, href, label, query }) => {
    withoutProducts = new Set(empty);
    answerListing = () => ({ ...listingPage(0), products: [] });
    const document = await renderPage(() => CategoryPage(hangerBolts(query)));
    const state = document.querySelector("main [data-testid=empty-category]");
    expect(state?.textContent).toContain("V této kategorii momentálně nejsou žádné produkty.");
    expect(state?.querySelector("a")?.textContent).toBe(label);
    expect(slugsOf(document, "main [data-testid=empty-category] a")).toEqual([href]);
    expect(document.querySelector("main [data-testid=category-filters]")).toBeNull();
    expect(slugsOf(document, "nav a")).toContain("/cs/kategorie/srouby-s-metrickym-zavitem");
    const metadata = await request.run(async () => await generateMetadata(hangerBolts(query)));
    expect(metadata.robots).toEqual({ follow: true, index: false });
  });
  it("lists a category with products and leaves it to the search engines", async () => {
    const document = await renderPage(() => CategoryPage(hangerBolts()));
    expect(document.querySelectorAll("main article").length).toBeGreaterThanOrEqual(3);
    expect(document.querySelector("[data-testid=empty-category]")).toBeNull();
    expect(document.querySelector("main [data-testid=category-filters]")).not.toBeNull();
    const metadata = await request.run(async () => await generateMetadata(hangerBolts()));
    expect(metadata).not.toHaveProperty("robots");
  });
  it("fails into the error view, never into „nothing found“, while the owner cannot search", async () => {
    listingOutage = true;
    await expect(
      renderPage(() =>
        CategoryPage({
          params: Promise.resolve({ slug: "srouby" }),
          searchParams: Promise.resolve({ q: "šroub nedostupný" }),
        }),
      ),
    ).rejects.toThrow();
    expect(listingQueries.map(({ q }) => q)).toContain("šroub nedostupný");
  });
});
