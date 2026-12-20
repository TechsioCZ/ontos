import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { Schema } from "effect";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { renderToReadableStream } from "react-dom/server.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { expect, it, rstest } from "@rstest/core";

import type { CatalogCategory } from "@/ontos/catalog-types";
import { serveHttp } from "../support/http";
import { ownerDouble, relayedCalls, stubStorefrontClient } from "../support/owner-relay";
import type { OwnerCall } from "../support/owner-relay";

const categories: CatalogCategory[] = [
  {
    hasChildren: true,
    id: "material",
    name: "Nerezový spojovací materiál",
    parentId: null,
    position: 1,
    slug: "nerezovy-spojovaci-material",
  },
  {
    description: "Šrouby z nerezové oceli pro venkovní spoje.",
    hasChildren: true,
    id: "srouby",
    name: "Šrouby",
    parentId: "material",
    position: 1,
    slug: "srouby",
  },
  {
    hasChildren: false,
    id: "a2",
    imageAlt: "Nerezové šrouby A2",
    imageSrc: "/storefront/categories/srouby-a2.jpg",
    name: "Šrouby A2",
    parentId: "srouby",
    position: 1,
    slug: "srouby-a2",
  },
  {
    hasChildren: false,
    id: "a4",
    imageAlt: "Nerezové šrouby A4",
    imageSrc: "/storefront/categories/srouby-a4.jpg",
    name: "Šrouby A4",
    parentId: "srouby",
    position: 2,
    slug: "srouby-a4",
  },
  {
    hasChildren: false,
    id: "naradi",
    name: "Nerezový hutní materiál",
    parentId: null,
    position: 2,
    slug: "nerezovy-hutni-material",
  },
];

const gatewayRead = Schema.Struct({
  audience: Schema.String,
  query: Schema.optional(
    Schema.Struct({
      view: Schema.optional(
        Schema.Struct({
          storefrontCatalog: Schema.optional(
            Schema.StructWithRest(
              Schema.Struct({
                categorySlug: Schema.optional(Schema.String),
                includeCategories: Schema.optional(Schema.Boolean),
                includeCategoryContent: Schema.optional(Schema.Boolean),
                mode: Schema.optional(Schema.String),
                storefrontAppId: Schema.optional(Schema.String),
              }),
              [Schema.Record(Schema.String, Schema.Unknown)],
            ),
          ),
        }),
      ),
    }),
  ),
});
const readGateway = (owner: OwnerCall) =>
  Schema.decodeUnknownSync(gatewayRead)({ audience: owner.owner, query: owner.query });

const categoryInformation = (document: Document) => {
  const heading = document.querySelector('section[aria-labelledby="category-title"]');
  const links = (selector: string) =>
    [...document.querySelectorAll(selector)].map((link) => ({
      href: link.getAttribute("href"),
      label: link.textContent?.trim(),
    }));
  return {
    children: links("main .sf-category-card"),
    description: heading?.querySelector("p")?.textContent,
    images: [...document.querySelectorAll("main .sf-category-card img")].map((image) => ({
      alt: image.getAttribute("alt"),
      src: new URL(image.getAttribute("src") ?? "", "http://shop.test").searchParams.get("url"),
    })),
    navigation: links('aside a[href*="/kategorie/"]'),
    title: document.querySelector("h1")?.textContent,
  };
};

const renderCategory = async (compact: boolean) => {
  // Each representation gets fresh real modules and the same native Next/React SSR runtime.
  rstest.resetModules();
  const [
    { default: CategoryPage },
    { getShellSnapshot },
    { CatalogProvider },
    { MarketProvider },
    { BrandProvider },
    { akros },
    { toClientBrand },
    { CartProvider },
    { nextRequest },
  ] = await Promise.all([
    import("@/app/kategorie/[slug]/page"),
    import("@/ontos/catalog-server"),
    import("@/ontos/catalog-provider"),
    import("@/ontos/market-context"),
    import("@/brand/brand-context"),
    import("@/brand/akros"),
    import("@/brand"),
    import("@/features/cart/cart-provider"),
    import("../support/next-request"),
  ]);
  const navigation = categories.map(
    ({ description: _description, imageAlt: _alt, imageSrc: _src, ...node }) => node,
  );
  const content = categories.filter((node) => node.id === "srouby" || node.parentId === "srouby");
  const headers = {};
  const network = await serveHttp(
    ownerDouble(async (owner) => {
      const body = readGateway(owner);
      if (body.audience === "commerce-market-catalog") {
        return Response.json(activeMarketCatalog, { headers });
      }
      const query = body.query?.view?.storefrontCatalog;
      if (query === undefined) {
        throw new Error("Missing storefront catalog query");
      }
      const categoryContent = (() => {
        if (query.mode === "categories") {
          return { categories: compact ? navigation : categories };
        }
        if (query.includeCategoryContent === true) {
          return { categories: compact ? content : categories };
        }
        return {};
      })();
      return Response.json(
        {
          homepageFeaturedProductIds: [],
          market: catalogMarket,
          page: 1,
          pageSize: 24,
          products: [],
          total: 0,
          ...categoryContent,
        },
        { headers },
      );
    }),
  );
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  const request = nextRequest(`${network.origin}/cs/kategorie/srouby`, {
    headers: { "x-akros-market-locale": "cs" },
  });
  const browser = new Window();
  const navigationQuery = {
    includeCategories: true,
    marketId: catalogMarket.marketId,
    mode: "categories",
    storefrontAppId: "akros-storefront",
  };
  const navigationQueries = async () => {
    await network.idle();
    const queriesSource = await relayedCalls(network.requests);
    const queries = queriesSource.map((owner) => readGateway(owner).query?.view?.storefrontCatalog);
    // The catalogue revision check (includeCategories: false) reads no navigation.
    return queries.filter(
      (query) => query?.mode === "categories" && query.includeCategories !== false,
    );
  };
  try {
    return await request.run(async () => {
      // These calls share Next stores, not an RSC cache dispatcher or an acquired operation holder. The root tree is
      // shared per process for 60 s (400f19cd47): the shell's one navigation read serves the page and its branch.
      const snapshot = await getShellSnapshot();
      const shellNavigation = await navigationQueries();
      expect(shellNavigation).toEqual([navigationQuery]);
      const page = await CategoryPage({
        params: Promise.resolve({ slug: "srouby" }),
        searchParams: Promise.resolve({}),
      });
      const pageNavigation = await navigationQueries();
      expect(pageNavigation.slice(shellNavigation.length)).toEqual([]);
      const Component = () => (
        <MarketProvider
          market={{
            configured: true,
            countries: [],
            currency: "CZK",
            formatLocale: "cs-CZ",
            live: [],
            locale: "cs",
            marketCode: "",
          }}
        >
          <BrandProvider brand={toClientBrand(akros, "cs")}>
            <CatalogProvider snapshot={snapshot}>
              <CartProvider storage={null}>{page}</CartProvider>
            </CatalogProvider>
          </BrandProvider>
        </MarketProvider>
      );
      const errors: unknown[] = [];
      const { default: singletonRouter } = await import("next/router");
      const router = adaptForAppRouterInstance(singletonRouter);
      const stream = await renderToReadableStream(
        <AppRouterContext.Provider value={router}>
          <Component />
        </AppRouterContext.Provider>,
        {
          onError: (error) => {
            errors.push(error);
          },
        },
      );
      await stream.allReady;
      const html = await new Response(stream).text();
      if (errors.length) {
        throw new AggregateError(errors, "Category server render failed");
      }
      const document = new browser.DOMParser().parseFromString(html, "text/html");
      await network.idle();
      const queriesSource = await relayedCalls(network.requests);
      const queries = queriesSource.map(
        (owner) => readGateway(owner).query?.view?.storefrontCatalog,
      );
      // The async CategoryBranch is another independent operation during the subsequent SSR render; it reads the
      // shared tree too.
      expect(
        queries
          .filter((query) => query?.mode === "categories" && query.includeCategories !== false)
          .slice(pageNavigation.length),
      ).toEqual([]);
      expect(queries).toContainEqual(
        expect.objectContaining({
          categorySlug: "srouby",
          includeCategories: false,
          includeCategoryContent: true,
        }),
      );
      return categoryInformation(document);
    });
  } finally {
    await request.close();
    await network.close();
    await browser.happyDOM.close();
    rstest.unstubAllEnvs();
  }
};

it("preserves category content, child images and compact navigation across independent shell/page/branch operations", async () => {
  const full = await renderCategory(false);
  const compact = await renderCategory(true);

  expect(compact).toEqual(full);
  expect(compact).toMatchObject({
    children: [
      { href: "/cs/kategorie/srouby-a2", label: "Šrouby A2" },
      { href: "/cs/kategorie/srouby-a4", label: "Šrouby A4" },
    ],
    description: "Šrouby z nerezové oceli pro venkovní spoje.",
    images: [
      { alt: "Nerezové šrouby A2", src: "/storefront/categories/srouby-a2.jpg" },
      { alt: "Nerezové šrouby A4", src: "/storefront/categories/srouby-a4.jpg" },
    ],
    title: "Šrouby",
  });
  expect(compact.navigation).toEqual(
    expect.arrayContaining([
      { href: "/cs/kategorie/nerezovy-spojovaci-material", label: "Nerezový spojovací materiál" },
      { href: "/cs/kategorie/srouby", label: "Šrouby" },
      { href: "/cs/kategorie/srouby-a2", label: "Šrouby A2" },
      { href: "/cs/kategorie/srouby-a4", label: "Šrouby A4" },
      { href: "/cs/kategorie/nerezovy-hutni-material", label: "Nerezový hutní materiál" },
    ]),
  );
});
