// @vitest-environment node
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { within } from "@testing-library/react";
import { Option, Schema } from "effect";
import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CatalogProduct } from "@/ontos/catalog-types";
import { fixtureCategories, fixtureProducts } from "../support/catalog-fixture";
import { serveHttp } from "../support/http";
import { TEST_ACCESS_TOKEN, ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { nextRequest } from "../support/next-request";

const product = fixtureProducts.find((candidate) => candidate.detail.variants.length > 1);
if (product === undefined) {
  throw new Error("Product fixture must include multiple variants");
}
const sale = fixtureProducts.filter(
  (candidate) => candidate.isSale && candidate.stockCount >= candidate.minimumQuantity,
);

// Serve owner records, not the storefront's already-projected model. Card responses omit variants.
const ownerProduct = (input: CatalogProduct, full: boolean) => {
  const { detail, ...card } = input;
  return {
    ...card,
    availability: input.stockCount >= input.minimumQuantity ? "IN_STOCK" : "OUT_OF_STOCK",
    currentPriceMinor: detail.priceTiers[0]?.priceExcludingVatMinor ?? input.priceMinor,
    descriptionParagraphs: full ? detail.descriptionParagraphs : [],
    grossPriceMinor: input.priceMinor,
    parameters: full ? detail.parameters : [],
    stockOnHand: input.stockCount,
    variantRecords: full
      ? detail.variants.map((variant) => ({
          ...variant,
          availability: variant.stockCount >= variant.minimumQuantity ? "IN_STOCK" : "OUT_OF_STOCK",
          grossPriceMinor: variant.priceMinor,
          name: variant.label,
          priceMinor: variant.priceTiers[0]?.priceExcludingVatMinor ?? variant.priceMinor,
          stockOnHand: variant.stockCount,
        }))
      : [],
  };
};

const CatalogRead = Schema.Struct({
  featured: Schema.optional(Schema.Boolean),
  fields: Schema.optional(Schema.Literals(["card", "full"])),
  includeCategories: Schema.Boolean,
  label: Schema.optional(Schema.Literals(["new", "action", "sale"])),
  marketId: Schema.optional(Schema.Literal(catalogMarket.marketId)),
  mode: Schema.optional(Schema.Literal("categories")),
  pageSize: Schema.optional(Schema.Number),
  slug: Schema.optional(Schema.String),
  storefrontAppId: Schema.Literal("akros-storefront"),
});
const GatewayRead = Schema.Struct({
  audience: Schema.String,
  query: Schema.Unknown,
  readName: Schema.String,
});
const MarketOfferRead = Schema.Struct({
  view: Schema.Struct({
    storefront: Schema.Literal(true),
    storefrontCatalog: Schema.Struct({
      includeCategories: Schema.Literal(false),
      marketId: Schema.Literal(catalogMarket.marketId),
      mode: Schema.Literal("categories"),
    }),
  }),
});
const MerchandiseRead = Schema.Struct({
  view: Schema.Struct({ storefront: Schema.Literal(true), storefrontCatalog: CatalogRead }),
});

const searchParams = new URLSearchParams();

let failFlagged = false;
let runtime: Awaited<ReturnType<typeof setup>>;

const setup = async () => {
  const reads: Schema.Schema.Type<typeof CatalogRead>[] = [];
  let detailName = product.name;
  const network = await serveHttp(
    ownerDouble(async (owner) => {
      if (owner.method !== "POST" || owner.authorization !== `Bearer ${TEST_ACCESS_TOKEN}`) {
        return new Response("Unexpected owner request", { status: 404 });
      }
      const body = Schema.decodeUnknownSync(GatewayRead)({
        audience: owner.owner,
        query: owner.query,
        readName: owner.readName,
      });
      const headers = {};
      if (
        body.audience === "commerce-market-catalog" &&
        body.readName === "current-market-catalog"
      ) {
        return Response.json(activeMarketCatalog, { headers });
      }
      if (body.audience !== "merchandise" || body.readName !== "records") {
        return new Response("Unexpected owner read", { status: 404 });
      }
      if (
        Option.isSome(
          Schema.decodeUnknownOption(MarketOfferRead, { onExcessProperty: "error" })(body.query),
        )
      ) {
        return Response.json({ market: catalogMarket, products: [] }, { headers });
      }
      const query = Schema.decodeUnknownSync(MerchandiseRead, { onExcessProperty: "error" })(
        body.query,
      ).view.storefrontCatalog;
      reads.push(query);
      if (failFlagged && query.label !== undefined) {
        return Response.json({ code: "flagged_read_failed" }, { headers, status: 400 });
      }
      let products: CatalogProduct[] = [];
      if (query.slug !== undefined && query.slug !== "") {
        products = [product].filter((candidate) => candidate.slug === query.slug);
      } else if (query.label !== undefined) {
        products = sale;
      }
      return Response.json(
        {
          categories: query.includeCategories ? fixtureCategories : [],
          homepageFeaturedProductIds: [],
          market: catalogMarket,
          page: 1,
          pageSize: query.pageSize ?? products.length,
          products: products.map((candidate) =>
            ownerProduct(
              query.slug !== undefined && query.slug !== ""
                ? { ...candidate, name: detailName }
                : candidate,
              query.fields === "full",
            ),
          ),
          revision: 1,
          total: products.length,
        },
        { headers },
      );
    }),
  );
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  vi.stubEnv("STOREFRONT_BRAND", "akros");
  const request = nextRequest(`${network.origin}/cs`, {
    headers: { "x-akros-market-locale": "cs" },
  });
  const [productPage, newsPage, cart, providers, routerContext, hooksContext, router, adapters] =
    await Promise.all([
      import("@/app/produkt/[slug]/page"),
      import("@/app/novinky-a-akce/page"),
      import("@/features/cart/cart-provider"),
      import("../support/storefront"),
      import("next/dist/shared/lib/app-router-context.shared-runtime"),
      import("next/dist/shared/lib/hooks-client-context.shared-runtime"),
      import("next/router"),
      import("next/dist/shared/lib/router/adapters"),
    ]);
  const { CartProvider } = cart;
  const { StorefrontProviders } = providers;
  const { AppRouterContext } = routerContext;
  const { PathnameContext, SearchParamsContext } = hooksContext;

  const browser = new Window();
  const appRouter = adapters.adaptForAppRouterInstance(router.default);
  // The parsed body belongs to this happy-dom realm, not Node's global DOM types.
  const RenderedElement = Schema.declare((value): value is HTMLElement =>
    Schema.is(Schema.instanceOf(browser.HTMLElement))(value),
  );
  const renderPage = async (page: ReactNode, pathname: string) => {
    // React's real server stream resolves async pages AND the real async CategoryBranch.
    // No tree-walking, shell replacement, DOM/global writes, hydration or browser interaction claims.
    const stream = await request.run(() =>
      renderToReadableStream(
        <AppRouterContext.Provider value={appRouter}>
          <PathnameContext.Provider value={pathname}>
            <SearchParamsContext.Provider value={searchParams}>
              <StorefrontProviders>
                <CartProvider storage={null}>{page}</CartProvider>
              </StorefrontProviders>
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
      ),
    );
    await stream.allReady;
    const html = await new Response(stream).text();
    const container: unknown = new browser.DOMParser().parseFromString(html, "text/html").body;
    await network.idle();
    expect(container).toBeInstanceOf(browser.HTMLElement);
    const renderedContainer = Schema.decodeUnknownSync(RenderedElement)(container);
    return { container: renderedContainer, screen: within(renderedContainer) };
  };
  return {
    browser,
    generateMetadata: productPage.generateMetadata,
    network,
    NewsPage: newsPage.default,
    ProductPage: productPage.default,
    reads,
    renderPage,
    request,
    setDetailName: (name: string) => {
      detailName = name;
    },
  };
};

beforeEach(async () => {
  // Fresh real module instances and owner state isolate cases without replacing exports.
  vi.resetModules();
  failFlagged = false;
  runtime = await setup();
});
afterEach(async () => {
  try {
    await runtime.request.close();
  } finally {
    await runtime.network.close();
    await runtime.browser.happyDOM.close();
    vi.unstubAllEnvs();
  }
});

describe("OntOS product and news pages", () => {
  it("reads one product for rendering and refreshes a separately invoked metadata operation", async () => {
    const { ProductPage } = runtime;
    const props = {
      params: Promise.resolve({ slug: product.slug }),
      searchParams: Promise.resolve({}),
    };
    const { container, screen } = await runtime.renderPage(
      <ProductPage {...props} />,
      `/produkt/${product.slug}`,
    );
    const detailQuery = {
      fields: "full",
      includeCategories: false,
      marketId: catalogMarket.marketId,
      pageSize: 1,
      slug: product.slug,
      storefrontAppId: "akros-storefront",
    };
    expect(runtime.reads.filter((query) => query.slug !== undefined)).toEqual([detailQuery]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(product.name);
    // The stream is complete. A later direct metadata call shares Next stores, not that render's holder.
    const updatedName = `${product.name} — aktualizováno`;
    runtime.setDetailName(updatedName);
    const beforeMetadata = runtime.reads.length;
    // Public product reads are shared across requests for 15 s: the metadata call reuses the render's read.
    expect(await runtime.request.run(() => runtime.generateMetadata(props))).toMatchObject({
      title: product.name,
    });
    await runtime.network.idle();
    expect(runtime.reads.slice(beforeMetadata).filter((query) => query.slug !== undefined)).toEqual(
      [],
    );
    expect(runtime.reads.filter((query) => query.slug !== undefined)).toEqual([detailQuery]);
    expect(container.querySelector(".sf-shell > .sf-header")).not.toBeNull();
    expect(container.querySelector(".sf-sidebar")).not.toBeNull();
  });
  it("reads the new and promotion sections as flagged OntOS card pages", async () => {
    const { NewsPage } = runtime;
    const { container, screen } = await runtime.renderPage(<NewsPage />, "/novinky-a-akce");
    expect(runtime.reads.filter((query) => query.label !== undefined)).toEqual(
      ["new", "action", "sale"].map((label) => ({
        fields: "card",
        includeCategories: false,
        label,
        marketId: catalogMarket.marketId,
        pageSize: 48,
        storefrontAppId: "akros-storefront",
      })),
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Novinky a akce");
    expect(container.querySelectorAll(".sf-catalog-product-card").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Doprodej").length).toBeGreaterThan(0);
    expect(container.querySelector(".sf-shell > .sf-header")).not.toBeNull();
  });
  it("keeps the page up when a flagged read fails", async () => {
    failFlagged = true;
    const { NewsPage } = runtime;
    const { container, screen } = await runtime.renderPage(<NewsPage />, "/novinky-a-akce");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Novinky a akce");
    expect(runtime.reads.some((query) => query.label === "new")).toBe(true);
    expect(runtime.reads.some((query) => query.label === "action")).toBe(true);
    expect(container.querySelector(".sf-shell > .sf-header")).not.toBeNull();
  });
});
