import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { Schema } from "effect";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { prerender } from "react-dom/static.node";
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
    seoTitle: "Nerezové šrouby pro venkovní spoje",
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
    id: "other",
    name: "Další šrouby",
    parentId: "srouby",
    position: 3,
    slug: "dalsi-srouby",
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
  const links = (selector: string) =>
    [...document.querySelectorAll(selector)].map((link) => ({
      href: link.getAttribute("href"),
    }));
  return {
    children: links("main .sf-category-card"),
    images: [...document.querySelectorAll("main .sf-category-card img")].map((image) => ({
      src: new URL(image.getAttribute("src") ?? "", "http://shop.test").searchParams.get("url"),
    })),
    navigation: links('aside a[href*="/kategorie/"]'),
  };
};

const renderCategory = async (compact: boolean) => {
  // Each representation gets fresh real modules and the same native Next/React SSR runtime.
  rstest.resetModules();
  const [
    { default: CategoryPage, generateMetadata },
    { getShellSnapshot },
    { CatalogProvider },
    { MarketProvider },
    { BrandProvider },
    { akros },
    { toClientBrand },
    { CartProvider },
    { nextRequest },
    { clearFreshReads },
    { resetLiveChanges },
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
    import("@/ontos/fresh-read"),
    import("@/ontos/live-changes"),
  ]);
  const navigation = categories.map(
    ({ description: _description, imageAlt: _alt, imageSrc: _src, ...node }) => node,
  );
  const content = categories.filter((node) => node.id === "srouby" || node.parentId === "srouby");
  const headers = {};
  const cards = Promise.withResolvers<boolean>();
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
      if (query.includeCategoryContent === true) {
        await cards.promise;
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
      // shared per process for four minutes (400f19cd47): the shell's one navigation read serves the page and its branch.
      const snapshot = await getShellSnapshot();
      const shellNavigation = await navigationQueries();
      expect(shellNavigation).toEqual([navigationQuery]);
      const page = await CategoryPage({
        params: Promise.resolve({ slug: "srouby" }),
        searchParams: Promise.resolve({}),
      });
      // The page can hand React its main and breadcrumb before cold content is ready.
      cards.resolve(true);
      // A stored SEO text wins; without one the category's short description, which its own read carries, is published.
      expect(
        await generateMetadata({
          params: Promise.resolve({ slug: "srouby" }),
          searchParams: Promise.resolve({}),
        }),
      ).toMatchObject({
        description:
          "Šrouby z nerezové oceli pro venkovní spoje. Šrouby v e-shopu AKROS. Sortiment: Nerezový spojovací materiál. Ceny a skladová dostupnost online.",
        title: "Nerezové šrouby pro venkovní spoje",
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
      // DOMParser cannot run React’s stream reveal scripts. Assert the fully resolved HTML.
      const { prelude } = await prerender(
        <AppRouterContext.Provider value={router}>
          <Component />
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
      expect(queries.filter((query) => query?.includeCategoryContent === true)).toHaveLength(1);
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
    // The second render evicts this reader before the test-level teardown can reach it.
    cards.resolve(true);
    clearFreshReads();
    const { clearSharedReads } = await import("@/ontos/shared-read");
    clearSharedReads();
    resetLiveChanges();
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
      { href: "/cs/kategorie/srouby-a2" },
      { href: "/cs/kategorie/srouby-a4" },
      { href: "/cs/kategorie/dalsi-srouby" },
    ],
    images: [
      { src: "/storefront/categories/srouby-a2.jpg" },
      { src: "/storefront/categories/srouby-a4.jpg" },
    ],
  });
  expect(compact.navigation).toEqual(
    expect.arrayContaining([
      { href: "/cs/kategorie/nerezovy-spojovaci-material" },
      { href: "/cs/kategorie/srouby" },
      { href: "/cs/kategorie/srouby-a2" },
      { href: "/cs/kategorie/srouby-a4" },
      { href: "/cs/kategorie/nerezovy-hutni-material" },
    ]),
  );
});
