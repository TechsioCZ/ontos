import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { within } from "@testing-library/react";
import { Window } from "happy-dom";
import { Schema } from "effect";
import { renderToReadableStream } from "react-dom/server.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";

import ProductPage from "@/app/produkt/[slug]/page";
import { akros } from "@/brand/akros";
import { toClientBrand } from "@/brand";
import { BrandProvider } from "@/brand/brand-context";
import { CartProvider } from "@/features/cart/cart-provider";
import { CatalogProvider } from "@/ontos/catalog-provider";
import { MarketProvider } from "@/ontos/market-context";
import type { CatalogProduct } from "@/ontos/catalog-types";
import { fixtureCatalog, fixtureProducts } from "../support/catalog-fixture";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { nextRequest } from "../support/next-request";
import { unmarketedMarket } from "../support/market-fixture";

const withVariants = fixtureProducts.find(
  (candidate) =>
    candidate.detail.variants.length > 2 &&
    candidate.detail.variants.every((variant) => variant.priceMinor > 0),
);
const plainProduct = fixtureProducts.find(
  (candidate) => candidate.detail.variants.length === 0 && candidate.priceMinor > 0,
);
if (withVariants === undefined || plainProduct === undefined) {
  throw new Error("Product detail fixtures require products with and without variants");
}
const plain: CatalogProduct = {
  ...plainProduct,
  // Weight is projected from the source-feed SKU index, not an owner netWeight field.
  netWeight: 0.0034,
  sku: "100084a0040035",
  unit: "ks",
};
// product-16800: its cheapest variant packs 1 000 ks, the two variants a shopper opens pack 500 and 100 ks.
const [smallest, large, small] = withVariants.detail.variants;
const packed: CatalogProduct = {
  ...withVariants,
  detail: {
    ...withVariants.detail,
    variants: [
      { ...smallest, packageQuantity: 1000, priceMinor: 50 },
      { ...large, packageQuantity: 500, priceMinor: 138 },
      { ...small, packageQuantity: 100, priceMinor: 373 },
    ].map((variant) => ({
      ...variant,
      minimumQuantity: 1,
      orderQuantityMode: "MINIMUM_MULTIPLE" as const,
      quantityStep: 1,
      stockCount: 5000,
    })),
  },
  id: "product-packed",
  slug: "packed-variants",
};
const products = [withVariants, plain, packed];
const categories = [
  ...new Map(
    products.flatMap((product) => {
      const category = fixtureCatalog.getCategoryById(product.categoryId);
      return category
        ? fixtureCatalog.getCategoryTrail(category).map((node) => [node.id, node] as const)
        : [];
    }),
  ).values(),
];

// Serve the owner's wire shape: production projection must recover every rendered variant and price.
const ownerProduct = (product: CatalogProduct) => ({
  ...product,
  availability: "IN_STOCK",
  currentPriceMinor: product.detail.priceTiers[0]?.priceExcludingVatMinor ?? product.priceMinor,
  grossPriceMinor: product.priceMinor,
  parameters: product.detail.parameters,
  stockOnHand: product.stockCount,
  stockTracked: true,
  variantRecords: product.detail.variants.map((variant) => ({
    ...variant,
    availability: "IN_STOCK",
    grossPriceMinor: variant.priceMinor,
    name: variant.label,
    priceMinor: variant.priceTiers[0]?.priceExcludingVatMinor ?? variant.priceMinor,
    stockOnHand: variant.stockCount,
  })),
});

const gatewayRead = Schema.Struct({ audience: Schema.String, query: Schema.Unknown });
const catalogRead = Schema.Struct({
  view: Schema.Struct({
    storefront: Schema.Literal(true),
    storefrontCatalog: Schema.Struct({
      featured: Schema.optional(Schema.Boolean),
      mode: Schema.optional(Schema.String),
      slug: Schema.optional(Schema.String),
    }),
  }),
});

let network: Awaited<ReturnType<typeof serveHttp>>;
let browser: Window | null = null;
let screen: ReturnType<typeof within>;
// The parser belongs to a separate happy-dom realm, not the Node test globals.
const renderedElement = Schema.declare(
  (value): value is HTMLElement =>
    browser !== null &&
    Schema.is(Schema.ObjectKeyword)(value) &&
    Object.prototype.isPrototypeOf.call(browser.HTMLElement.prototype, value),
);
const cleanup = () => {
  browser?.close();
  browser = null;
};
beforeEach(async () => {
  network = await serveHttp(
    ownerDouble(async (owner) => {
      const { audience, query } = Schema.decodeUnknownSync(gatewayRead)({
        audience: owner.owner,
        query: owner.query,
      });
      if (audience === "commerce-market-catalog") {
        return Response.json(activeMarketCatalog);
      }
      if (audience !== "merchandise") {
        return new Response("Unexpected audience", { status: 400 });
      }
      const catalog = Schema.decodeUnknownSync(catalogRead)(query).view.storefrontCatalog;
      const selected =
        catalog.mode === "categories" || catalog.featured === true
          ? []
          : products.filter((product) => product.slug === catalog.slug).map(ownerProduct);
      return Response.json({
        categories,
        homepageFeaturedProductIds: [],
        market: catalogMarket,
        page: 1,
        pageSize: 1,
        products: selected,
        total: selected.length,
      });
    }),
  );
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
});
afterEach(async () => {
  cleanup();
  try {
    await network.idle();
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

const createSearchParams = (params: ConstructorParameters<typeof URLSearchParams>[0]) =>
  new URLSearchParams(params);

const renderPage = async (
  product: CatalogProduct,
  searchParams: { variant?: string; variantIds?: string } = {},
) => {
  const pathname = `/produkt/${product.slug}`;
  const request = nextRequest(`${network.origin}/cs${pathname}`, {
    headers: { "x-akros-market-locale": "cs", "x-akros-store-path": pathname },
  });
  const errors: unknown[] = [];
  const urlSearchParams = createSearchParams(searchParams);
  try {
    // React's server stream resolves the async page AND the real async CategoryBranch.
    // These cases guard server-rendered content, not hydration or purchase interactions.
    const html = await request.run(async () => {
      const { default: singletonRouter } = await import("next/router");
      const router = adaptForAppRouterInstance(singletonRouter);
      const localizedPathname = `/cs${pathname}`;
      const stream = await renderToReadableStream(
        <AppRouterContext.Provider value={router}>
          <PathnameContext.Provider value={localizedPathname}>
            <SearchParamsContext.Provider value={urlSearchParams}>
              <MarketProvider market={{ ...unmarketedMarket, live: [] }}>
                <BrandProvider brand={toClientBrand(akros, "cs")}>
                  <CatalogProvider
                    snapshot={{
                      catalog: { homepageFeaturedProductIds: [], products: [] },
                      categories: {
                        categories: categories.filter(
                          (category) =>
                            category.parentId === undefined ||
                            category.parentId === null ||
                            category.parentId === "",
                        ),
                      },
                    }}
                  >
                    <CartProvider storage={null}>
                      <ProductPage
                        params={Promise.resolve({ slug: product.slug })}
                        searchParams={Promise.resolve(searchParams)}
                      />
                    </CartProvider>
                  </CatalogProvider>
                </BrandProvider>
              </MarketProvider>
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
        {
          onError: (error) => {
            errors.push(error);
          },
        },
      );
      await stream.allReady;
      return await new Response(stream).text();
    });
    if (errors.length) {
      throw new AggregateError(errors, "Product server render failed");
    }
    browser = new Window({ url: `${network.origin}/cs${pathname}` });
    const document = new browser.DOMParser().parseFromString(html, "text/html");
    const container = Schema.decodeUnknownSync(renderedElement)(document.body);
    screen = within(container);
    return { container };
  } finally {
    await request.close();
  }
};

describe("product detail page", () => {
  it("exposes every owner variant for purchase", async () => {
    const { container } = await renderPage(withVariants);
    const main = container.querySelector("main");
    if (main === null) {
      throw new Error("Server HTML has no main element");
    }
    expect(main.querySelector("h1#product-title")?.textContent).toBe(withVariants.name);
    expect(main.querySelector("#product-variants .sf-variant-table__order")).not.toBeNull();
    expect(screen.getAllByRole("button", { name: /^Koupit/u }).length).toBeGreaterThan(0);
    const table = screen.getByRole("table", { name: "Varianty produktu" });
    expect(within(table).getAllByRole("row")).toHaveLength(withVariants.detail.variants.length + 1);
    expect(container.querySelector('a[href="/cs/doprava-a-platba"]')).not.toBeNull();
  });

  it("narrows the table to a shared variant selection and reports a vanished one", async () => {
    const [first] = withVariants.detail.variants;
    await renderPage(withVariants, { variantIds: `${first.id},gone` });
    const table = screen.getByRole("table", { name: "Varianty produktu" });
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(
      screen.getByText(/Sdílený výběr: 1 variant\. Část sdílených variant již není v katalogu\./u),
    ).toBeTruthy();
    cleanup();
    await renderPage(withVariants, { variantIds: "gone" });
    expect(screen.getByText("Sdílené varianty již nejsou v katalogu.")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Varianty produktu" })).toBeNull();
  });

  it("shows a package size only per variant, never the cheapest variant's as the product's", async () => {
    await renderPage(packed, { variantIds: `${large.id},${small.id}` });
    expect(screen.queryByText("Počet v balení")).toBeNull();
    const table = screen.getByRole("table", { name: "Varianty produktu" });
    const packages = within(table)
      .getAllByRole("button", { name: /^Koupit celé balení/u })
      .map((button) => button.textContent?.replaceAll(/\s/gu, " "));
    expect(packages).toEqual([
      expect.stringContaining("(500 ks)"),
      expect.stringContaining("(100 ks)"),
    ]);
  });

  it("shows the source weight and the purchase form of a product without variants", async () => {
    const { container } = await renderPage(plain);
    expect(screen.getByText("Hmotnost")).toBeTruthy();
    expect(screen.getByText("0,0034 kg")).toBeTruthy();
    expect(container.querySelector("main .sf-purchase-form")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Koupit" })).toBeTruthy();
    expect(screen.getByRole("button", { name: `Uložit ${plain.name} do oblíbených` })).toBeTruthy();
  });

  it("hides the purchase of a product without variants behind a vanished shared selection", async () => {
    const { container } = await renderPage(plain, { variantIds: "gone" });
    expect(screen.getByText("Sdílené varianty již nejsou v katalogu.")).toBeTruthy();
    expect(container.querySelector(".sf-product-detail .sf-purchase-form")).toBeNull();
  });
});
