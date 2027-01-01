import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { build } from "esbuild";
import { Schema } from "effect";
import { StorefrontCatalogQuerySchema } from "@app/merchandise-storefront-contracts/storefront-records";
import type {
  CatalogQuery,
  getCatalogPage,
  getRecommendations,
  getCategoryBranch,
  getNavigationModel,
  getCategoryListing,
  getCategoryTree,
  getShellSnapshot,
  readCartProducts,
  readProducts,
} from "@/ontos/catalog-server";
import type { CatalogCategory } from "@/ontos/catalog-types";
import { observeCatalogWork } from "@/ontos/shopper-requests";
import type { CatalogWorkWindow } from "@/ontos/shopper-requests";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { browserAt, serveHttp } from "../support/http";
import type { nextRequest } from "../support/next-request";
import { TEST_ACCESS_TOKEN, ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import type { OwnerCall } from "../support/owner-relay";

interface Server {
  getCatalogPage: typeof getCatalogPage;
  getCategoryBranch: typeof getCategoryBranch;
  getCategoryListing: typeof getCategoryListing;
  getCategoryTree: typeof getCategoryTree;
  getNavigationModel: typeof getNavigationModel;
  getRecommendations: typeof getRecommendations;
  getShellSnapshot: typeof getShellSnapshot;
  readCartProducts: typeof readCartProducts;
  readProducts: typeof readProducts;
}
const gatewayReadSchema = Schema.Struct({
  audience: Schema.String,
  query: Schema.Struct({
    view: Schema.Struct({
      storefront: Schema.optionalKey(Schema.Boolean),
      storefrontCatalog: StorefrontCatalogQuerySchema,
    }),
  }),
  readName: Schema.String,
});
type Query = typeof gatewayReadSchema.Type.query;
type OwnerQuery = typeof StorefrontCatalogQuerySchema.Type;
const parseGatewayRead = Schema.decodeUnknownSync(gatewayReadSchema);
const parseAudience = Schema.decodeUnknownSync(Schema.Struct({ audience: Schema.String }));
const parseRenderResult = Schema.decodeUnknownSync(
  Schema.Struct({ probe: Schema.Array(Schema.Number) }),
);
type Read = [string, string, Query];
const storefrontAppId = "sroubshop-storefront";
const czMarketId = "0b3d6c1e-2f4a-4c5b-8d6e-7f8091a2b3c4";
const skMarketId = "5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f";
interface RequestMarket {
  id?: string;
}
const requestMarket: RequestMarket = { id: czMarketId };
const calls: Read[] = [];
const catalogOf = (call: Read) => {
  const { marketId, storefrontAppId: appId, ...query } = call[2].view.storefrontCatalog;
  expect(appId).toBe(storefrontAppId);
  expect(marketId).toBe(requestMarket.id);
  return query;
};
type CategoryFixture = Pick<
  CatalogCategory,
  | "id"
  | "parentId"
  | "slug"
  | "name"
  | "position"
  | "hasChildren"
  | "heading"
  | "description"
  | "longDescription"
  | "imageSrc"
  | "imageAlt"
>;
const category = (
  id: string,
  parentId: string | null,
  slug: string,
  content = false,
): CategoryFixture => {
  const node = { hasChildren: false, id, name: slug, parentId, position: 1, slug };
  if (!content) {
    return node;
  }
  return {
    ...node,
    description: `Popis ${slug}`,
    heading: `Nadpis ${slug}`,
    imageAlt: slug,
    imageSrc: "/akros/products/product-02.jpg",
    longDescription: "Velmi dlouhý popis kategorie",
  };
};
const product = (id: string) => ({
  active: true,
  availability: "IN_STOCK",
  currentPriceMinor: 100,
  grossPriceMinor: 121,
  id,
  minimumQuantity: 1,
  name: id,
  slug: id,
  stockOnHand: 5,
  variantSummary: { count: 0, minGrossPriceMinor: null, stockOnHand: 0, units: [] },
});
const tree = [
  category("root", null, "nerezovy-spojovaci-material", true),
  category("srouby", "root", "srouby"),
  category("din", "srouby", "din-933"),
  category("din-a2", "din", "din-933-a2"),
  category("other", null, "jina-sekce", true),
];

let server: Server;
let network: Awaited<ReturnType<typeof serveHttp>>;
let requestContext: typeof nextRequest;
let ownerUnavailable = false;
let revisionReads = 0;
let tariffReads = 0;
interface CatalogAnswer {
  categories?: CategoryFixture[];
  homepageFeaturedProductIds?: string[];
  page?: number;
  pageSize?: number;
  products?: ReturnType<typeof product>[];
  revision?: number;
  total?: number;
}
let answer: (catalog: OwnerQuery) => CatalogAnswer;
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const effectivePeriod = { startsAt: "2020-01-01T00:00:00.000Z" };
const marketCatalog = () => {
  const markets =
    requestMarket.id === undefined
      ? []
      : [
          { currency: "CZK", locale: "cs", marketId: czMarketId },
          { currency: "EUR", locale: "sk", marketId: skMarketId },
        ];
  return {
    associations: markets.map(({ marketId }) => ({
      channel: "B2C",
      effectivePeriod,
      marketRef: { resourceId: marketId },
      sellingLegalEntityRef: { resourceId: legalEntityId },
      storefrontRef: { appId: storefrontAppId, tenantId: "test-tenant" },
    })),
    markets: markets.map(({ locale, marketId }) => ({
      effectivePeriod,
      lifecycle: "ACTIVE",
      marketCode: `AKROS-${locale.toUpperCase()}`,
      marketRef: { resourceId: marketId },
      sellingLegalEntityRef: { resourceId: legalEntityId },
      supportedLocales: [locale],
    })),
  };
};
const inRequest = async <T>(action: () => T): Promise<Awaited<T>> => {
  const context = requestContext("http://shop.test/", {
    headers: { "x-akros-market-locale": requestMarket.id === skMarketId ? "sk" : "cs" },
  });
  try {
    return await context.run(action);
  } finally {
    await context.close();
  }
};
const homeModel = async (categorySlug?: string) => {
  const page = await inRequest(() =>
    server.getCatalogPage({ featured: true, pageSize: 20 }, { categorySlug }),
  );
  return page.model;
};

// Next request stores supply headers/after, not React's render dispatcher. A native RSC
// render in a server-conditioned Node realm proves request memoization without replacing React.
const RSC_WORKER_TIMEOUT_MS = 10_000;

const buildConcurrentCatalog = async () => {
  const require = createRequire(import.meta.url);
  const storefront = fileURLToPath(new NodeURL("../../", import.meta.url));
  const bundle = await build({
    alias: {
      "server-only": require.resolve("next/dist/compiled/server-only/empty.js"),
      // Apply Next's RSC navigation alias: the default entry loads client contexts.
      "next/navigation": "next/dist/client/components/navigation.react-server.js",
    },
    bundle: true,
    format: "cjs",
    packages: "external",
    platform: "node",
    stdin: {
      contents: `
        import { cache, createElement } from "react";
        import { renderToReadableStream } from "next/dist/compiled/react-server-dom-webpack/server.node";
        import * as server from "./src/ontos/catalog-server";
        import { nextRequest } from "./tests/support/next-request";
        const context = nextRequest("http://shop.test/", {
          headers: { "x-akros-market-locale": "cs" },
        });
        let loads = 0;
        const memo = cache(() => ++loads);
        const probe = [];
        async function CatalogRender() {
          probe.push(memo());
          await Promise.all([
            server.getShellSnapshot(),
            server.getCategoryTree(undefined),
            server.getCategoryTree(""),
            server.getCatalogPage({ slug: "p1", pageSize: 1 }, { fields: "full" }),
            server.readProducts({ pageSize: 1, slug: "p1" }, "full"),
            server.getCatalogPage({ featured: true, pageSize: 20 }),
          ]);
          probe.push(memo());
          return "catalog render complete";
        }
        (async () => {
          try {
            await context.run(async () => {
              const errors = [];
              const stream = await renderToReadableStream(createElement(CatalogRender), {}, {
                onError(error) { errors.push(error); },
              });
              const payload = await new Response(stream).text();
              if (errors.length) throw errors[0];
              if (!payload.includes("catalog render complete")) throw new Error(payload);
            });
            process.send({ probe });
          } finally {
            await context.close();
            process.disconnect();
          }
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `,
      loader: "ts",
      resolveDir: storefront,
      sourcefile: "ontos-catalog-server-render.ts",
    },
    tsconfig: fileURLToPath(new NodeURL("../../tsconfig.json", import.meta.url)),
    write: false,
  });
  const [output] = bundle.outputFiles;
  if (output === undefined) {
    throw new Error("Missing catalog RSC entry bundle");
  }
  return output.text;
};

const renderConcurrentCatalog = async (entry: string) => {
  const require = createRequire(import.meta.url);
  const storefront = fileURLToPath(new NodeURL("../../", import.meta.url));
  const { promise, reject, resolve } = Promise.withResolvers<readonly number[]>();
  const child = spawn(
    process.execPath,
    [
      "--conditions=react-server",
      "--require",
      require.resolve("next/dist/server/node-environment-baseline"),
      "--input-type=commonjs",
    ],
    {
      cwd: storefront,
      env: process.env,
      signal: AbortSignal.timeout(RSC_WORKER_TIMEOUT_MS),
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    },
  );
  const { stderr: errors, stdin, stdout } = child;
  if (stdin === null || stdout === null || errors === null) {
    throw new Error("RSC process pipes were not created");
  }
  let stderr = "";
  let result: readonly number[] | undefined;
  errors.on("data", (chunk) => {
    stderr += String(chunk);
  });
  stdout.resume();
  child.on("error", reject);
  child.on("message", (message) => {
    try {
      result = parseRenderResult(message).probe;
    } catch (error) {
      reject(error);
    }
  });
  child.on("close", (code) => {
    if (code !== 0 || result === undefined) {
      reject(new Error(`Catalog RSC render exited ${code}: ${stderr}`));
    } else {
      resolve(result);
    }
  });
  stdin.end(entry);
  return await promise;
};

const respondToCatalog = (owner: OwnerCall) => {
  expect(owner.method).toBe("POST");
  expect(owner.authorization).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
  const input = { audience: owner.owner, query: owner.query, readName: owner.readName };
  const { audience } = parseAudience(input);
  const headers = {};
  if (audience === "commerce-market-catalog") {
    return Response.json(marketCatalog(), { headers });
  }
  const body = parseGatewayRead(input);
  const catalog = body.query.view.storefrontCatalog;
  // The catalogue revision check (the company head only) is not a product/navigation read either.
  if (
    Object.keys(catalog).toSorted().join(",") === "includeCategories,mode,storefrontAppId" &&
    catalog.mode === "categories" &&
    catalog.includeCategories === false
  ) {
    revisionReads += 1;
    return ownerUnavailable
      ? Response.json({ code: "owner_unavailable" }, { headers, status: 500 })
      : Response.json({ products: [], revision: answer(catalog).revision }, { headers });
  }
  if (
    Schema.is(Schema.Struct({ view: Schema.Struct({ storefrontCheckout: Schema.Literal(true) }) }))(
      owner.query,
    )
  ) {
    tariffReads += 1;
    return Response.json({
      checkout: {
        carrierTrackingAvailable: false,
        paymentAvailable: false,
        paymentMethods: [],
        shippingMethods: [{ id: "PARCEL", priceMinor: tariffReads * 100, title: "Parcel" }],
      },
      market: { marketId: catalog.marketId },
      revision: 1,
    });
  }
  // Market resolution's real offer reads are not product/navigation reads.
  if (
    Object.keys(catalog).toSorted().join(",") === "includeCategories,marketId,mode" &&
    catalog.mode === "categories" &&
    catalog.includeCategories === false
  ) {
    return Response.json(
      {
        market: {
          configured: true,
          currency: catalog.marketId === skMarketId ? "EUR" : "CZK",
          marketId: catalog.marketId,
        },
        products: [],
      },
      { headers },
    );
  }
  calls.push([body.audience, body.readName, body.query]);
  if (ownerUnavailable) {
    return Response.json({ code: "owner_unavailable" }, { headers, status: 500 });
  }
  return Response.json(answer(catalog), { headers });
};

beforeEach(async () => {
  rstest.resetModules();
  requestMarket.id = czMarketId;
  calls.length = 0;
  ownerUnavailable = false;
  revisionReads = 0;
  tariffReads = 0;
  answer = (catalog) => {
    const result: CatalogAnswer = { products: [], revision: 5 };
    if (catalog.mode !== "categories") {
      Object.assign(result, {
        homepageFeaturedProductIds: [],
        page: 1,
        pageSize: catalog.pageSize ?? 24,
        products: [product("p1")],
        total: 1,
      });
    }
    if (catalog.includeCategories === true || catalog.includeCategoryContent === true) {
      result.categories = tree.flatMap((node) => {
        const parent = tree.find((entry) => entry.slug === catalog.categorySlug);
        if (
          catalog.includeCategoryContent === true &&
          node.slug !== catalog.categorySlug &&
          node.parentId !== parent?.id
        ) {
          return [];
        }
        return [
          node.slug === catalog.categorySlug
            ? category(node.id, node.parentId, node.slug, true)
            : node,
        ];
      });
    }
    return result;
  };
  network = await serveHttp(ownerDouble(respondToCatalog));
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", storefrontAppId);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  ({ nextRequest: requestContext } = await import("../support/next-request"));
  server = await import("@/ontos/catalog-server");
});
const assertStorefrontCalls = () => {
  for (const call of calls) {
    expect(call[2].view.storefrontCatalog.storefrontAppId).toBe(storefrontAppId);
  }
};

afterEach(async () => {
  try {
    await network.idle();
    assertStorefrontCalls();
  } finally {
    rstest.useRealTimers();
    rstest.unstubAllEnvs();
    await network.close();
  }
});

const readCategoryListingPage = async () =>
  await inRequest(() => server.getCatalogPage({ categorySlug: "srouby", pageSize: 24 }));

describe("OntOS catalog server reads", () => {
  it("selects three usable checkout cards in home order without reading navigation", async () => {
    const ids = ["p1", "p2", "p3", "p4", "AKCE"];
    answer = () => ({
      homepageFeaturedProductIds: ["AKCE", "p4", "p2", "p1", "p3"],
      page: 1,
      pageSize: 20,
      products: ids.map(product),
      revision: 5,
      total: ids.length,
    });
    const { cards } = await inRequest(() => server.getRecommendations());
    expect(cards.map(({ id }) => id)).toEqual(["p4", "p2", "p1"]);
    expect(calls).toHaveLength(1);
    expect(catalogOf(calls[0])).toMatchObject({ featured: true, fields: "card" });
  });
  it("reads only the related selections, not the home page or navigation", async () => {
    const source = { id: "self", name: "Bolt", relatedProductIds: ["p2", "self", "p1"] };
    answer = () => ({ products: [product("p1"), product("p2")], revision: 5, total: 2 });
    const { cards, related } = await inRequest(() => server.getRecommendations({ source }));
    expect(related).toBe(true);
    expect(cards.map(({ id }) => id)).toEqual(["p2", "p1"]);
    expect(calls).toHaveLength(1);
    expect(catalogOf(calls[0])).toMatchObject({
      fields: "card",
      includeCategories: false,
      productIds: ["p2", "p1"],
    });
  });
  it("uses the supplied detail for recommendations without rereading it", async () => {
    answer = () => ({
      homepageFeaturedProductIds: ["p1", "p2"],
      page: 1,
      pageSize: 20,
      products: ["p1", "p2"].map((id) => ({ ...product(id), imageSrc: "/photo.jpg" })),
      revision: 5,
      total: 2,
    });
    const { cards } = await inRequest(() =>
      server.getRecommendations({ source: { id: "p1", name: "p1" } }),
    );
    expect(cards.map(({ id }) => id)).toEqual(["p2"]);
    expect(calls.filter((call) => catalogOf(call).slug === "p1")).toHaveLength(0);
  });
  it("ranks the three displayed recommendations by material, excluding self and missing images", async () => {
    const source = { id: "self", name: "Bolt A2" };
    const ids = ["self", "A2 missing", "c", "b", "a", "z A2"];
    answer = () => ({
      homepageFeaturedProductIds: ids,
      products: ids.map((id) => ({
        ...product(id),
        imageSrc: id.includes("missing") ? "" : "/photo.jpg",
      })),
      revision: 5,
      total: ids.length,
    });
    const { cards, related } = await inRequest(() => server.getRecommendations({ source }));
    expect(related).toBe(false);
    expect(cards.map(({ id }) => id)).toEqual(["z A2", "a", "b"]);
    expect(calls).toHaveLength(1);
  });
  const pricedViews = [
    {
      name: "product detail",
      read: async () => {
        const page = await inRequest(() =>
          server.readProducts({ pageSize: 1, slug: "p1" }, "full"),
        );
        return page.products[0];
      },
    },
    {
      name: "product listing",
      read: async () => {
        const page = await inRequest(() =>
          server.getCatalogPage({ categorySlug: "srouby", pageSize: 24 }),
        );
        return page.products[0];
      },
    },
    {
      name: "category first page",
      read: async () => {
        const page = await inRequest(() =>
          server.getCategoryListing({ categorySlug: "srouby", pageSize: 24 }),
        );
        return page.products[0];
      },
    },
    {
      name: "home selection",
      read: async () => {
        const model = await homeModel();
        return model.getProducts()[0];
      },
    },
  ];
  it.each(pricedViews)(
    "shows an admin price and stock edit on the first $name read 2 s after the save",
    async ({ read }: (typeof pricedViews)[number]) => {
      rstest.useFakeTimers({ toFake: ["Date"] });
      expect(await read()).toMatchObject({ priceMinor: 121, stockCount: 5 });
      answer = () => ({
        categories: tree,
        homepageFeaturedProductIds: [],
        page: 1,
        pageSize: 24,
        products: [{ ...product("p1"), grossPriceMinor: 242, stockOnHand: 2 }],
        revision: 6,
        total: 1,
      });
      rstest.advanceTimersByTime(2000);
      expect(await read()).toMatchObject({ priceMinor: 242, stockCount: 2 });
      await network.idle();
    },
  );
  it.each(pricedViews)(
    "keeps $name prices while the owner is unavailable, and rejects them once over 10 minutes old",
    async ({ read }: (typeof pricedViews)[number]) => {
      rstest.useFakeTimers({ toFake: ["Date"] });
      await read();
      ownerUnavailable = true;
      await expect(read()).resolves.toMatchObject({ priceMinor: 121 });
      rstest.advanceTimersByTime(20_000);
      await expect(read()).resolves.toMatchObject({ priceMinor: 121 });
      rstest.advanceTimersByTime(11 * 60_000);
      await expect(read()).rejects.toMatchObject({ code: "PRODUCT_DATA_UNAVAILABLE" });
    },
  );
  it("shares only display tariffs and never uses them for checkout", async () => {
    const { readCheckoutOptions, readDisplayTariffs } = await import("@/ontos/checkout-options");
    const display = async () => {
      const options = await inRequest(() => readDisplayTariffs());
      return options.shippingMethods[0].priceMinor;
    };
    expect(await Promise.all([display(), display()])).toEqual([100, 100]);
    const checkout = await inRequest(() => readCheckoutOptions());
    expect(checkout.shippingMethods[0].priceMinor).toBe(200);
    expect(await display()).toBe(100);
    requestMarket.id = skMarketId;
    expect(await display()).toBe(300);
  });
  it("does not refresh unchanged product data on every 15-second visit", async () => {
    rstest.useFakeTimers({ toFake: ["Date"] });
    const query = { pageSize: 1, slug: "p1" };
    const visit = async () => await inRequest(() => server.readProducts(query, "full"));
    await visit();
    rstest.advanceTimersByTime(180_000);
    await visit();
    await network.idle();
    expect(calls).toHaveLength(1);
  });
  it("checks the revision at most every 1.5 s and reads no catalogue again while it is unchanged", async () => {
    rstest.useFakeTimers({ toFake: ["Date"] });
    await readCategoryListingPage();
    await network.idle();
    const reads = calls.length;
    expect(revisionReads).toBe(1);
    await Promise.all(Array.from({ length: 5 }, readCategoryListingPage));
    rstest.advanceTimersByTime(2000);
    await Promise.all(Array.from({ length: 5 }, readCategoryListingPage));
    await network.idle();
    expect(calls).toHaveLength(reads);
    expect(revisionReads).toBe(2);
  });
  it("measures owner calls and projections by what began them, without a query or an id", async () => {
    const windows: CatalogWorkWindow[] = [];
    const stop = observeCatalogWork((window) => {
      windows.push(window);
    });
    try {
      const query = { pageSize: 1, slug: "private-slug" };
      await inRequest(() => server.readProducts(query, "full"));
      await inRequest(() => server.readProducts(query, "full", true));
      await inRequest(() => server.getCategoryListing({ categorySlug: "srouby", pageSize: 24 }));
      await network.idle();
    } finally {
      stop();
    }
    const work = windows.flatMap((window) => window.work);
    const counted = work
      .filter(({ phase }) => phase === "read" || phase === "project" || phase === "revision")
      .map(({ count, items, origin, phase, projection, reason, size }) =>
        [phase, reason, origin, projection, size, count, items].join(" "),
      );
    expect(counted.toSorted()).toEqual([
      "project direct visitor full none 1 1",
      "project miss visitor category none 1 3",
      "project miss visitor full none 1 1",
      "read direct visitor full 1 1 0",
      "read lookup detached head none 1 0",
      "read miss visitor category 2-24 1 0",
      "read miss visitor full 1 1 0",
      "revision advanced detached head none 1 0",
    ]);
    expect(JSON.stringify(windows)).not.toMatch(/private-slug|srouby|p1|[0-9a-f]{8}-/u);
  });
  it("reads products as bounded cards without the category tree and without unset keys", async () => {
    const unsetFilters: CatalogQuery = {};
    await inRequest(() =>
      server.readProducts(
        { categorySlug: "srouby", minMinor: unsetFilters.minMinor, page: 2, pageSize: 24, q: "" },
        "card",
      ),
    );
    await network.idle();
    expect(calls).toEqual([
      [
        "merchandise",
        "records",
        {
          view: {
            storefront: true,
            storefrontCatalog: {
              categorySlug: "srouby",
              fields: "card",
              includeCategories: false,
              marketId: czMarketId,
              page: 2,
              pageSize: 24,
              storefrontAppId,
            },
          },
        },
      ],
    ]);
  });
  it("rejects catalog reads before any market exists", async () => {
    delete requestMarket.id;
    await expect(
      inRequest(() => server.readProducts({ pageSize: 1, slug: "cache-test" }, "full")),
    ).rejects.toMatchObject({ status: 404 });
    await expect(inRequest(() => server.getCategoryTree())).rejects.toMatchObject({ status: 404 });
    await network.idle();
    expect(calls).toHaveLength(0);
  });
  it("shares equal product queries across independent requests; fresh reads bypass", async () => {
    await inRequest(() => server.readProducts({ pageSize: 1, slug: "same-query" }, "full"));
    await inRequest(() => server.readProducts({ pageSize: 1, slug: "same-query" }, "full"));
    await network.idle();
    expect(calls).toHaveLength(1);
    await inRequest(() => server.readProducts({ pageSize: 1, slug: "same-query" }, "full", true));
    await network.idle();
    expect(calls).toHaveLength(2);
  });
  it("shares the existence probe and rendered product despite query field insertion order", async () => {
    const probe = await inRequest(() => server.readProducts({ pageSize: 1, slug: "p1" }, "full"));
    const detail = { slug: "p1" };
    const rendered = await inRequest(() =>
      server.getCatalogPage({ ...detail, pageSize: 1 }, { fields: "full" }),
    );
    await network.idle();
    expect(probe.products.map(({ id }) => id)).toEqual(["p1"]);
    expect(rendered.products).toEqual(probe.products);
    expect(calls.map(catalogOf).filter((query) => query.fields === "full")).toHaveLength(1);
    expect(revisionReads).toBe(1);
  });
  it("keeps fields, filters, ID order and markets in the product cache identity", async () => {
    const detail = { pageSize: 1, slug: "p1" };
    await inRequest(() => server.readProducts(detail, "full"));
    await inRequest(() => server.readProducts(detail, "card"));
    await inRequest(() => server.readProducts({ ...detail, slug: "p2" }, "full"));
    await inRequest(() => server.readProducts({ ...detail, variantIds: ["v1", "v2"] }, "full"));
    await inRequest(() => server.readProducts({ ...detail, variantIds: ["v2", "v1"] }, "full"));
    await inRequest(() => server.readProducts({ pageSize: 2, productIds: ["p1", "p2"] }, "full"));
    await inRequest(() => server.readProducts({ pageSize: 2, productIds: ["p2", "p1"] }, "full"));
    requestMarket.id = skMarketId;
    await inRequest(() => server.readProducts(detail, "full"));
    await network.idle();
    expect(calls.map((call) => call[2].view.storefrontCatalog)).toEqual([
      expect.objectContaining({ ...detail, fields: "full", marketId: czMarketId }),
      expect.objectContaining({ ...detail, fields: "card", marketId: czMarketId }),
      expect.objectContaining({ ...detail, fields: "full", marketId: czMarketId, slug: "p2" }),
      expect.objectContaining({ ...detail, variantIds: ["v1", "v2"] }),
      expect.objectContaining({ ...detail, variantIds: ["v2", "v1"] }),
      expect.objectContaining({ pageSize: 2, productIds: ["p1", "p2"] }),
      expect.objectContaining({ pageSize: 2, productIds: ["p2", "p1"] }),
      expect.objectContaining({ ...detail, fields: "full", marketId: skMarketId }),
    ]);
  });
  describe("with a native React server render", () => {
    let entry: string;
    beforeAll(async () => {
      entry = await buildConcurrentCatalog();
    }, RSC_WORKER_TIMEOUT_MS);

    it(
      "joins layout and page tree reads with omitted, undefined and empty arguments",
      async () => {
        expect(await renderConcurrentCatalog(entry)).toEqual([1, 1]);
        await network.idle();
        const queries = calls.map(catalogOf);
        expect(queries.filter((call) => call.includeCategories === true)).toHaveLength(1);
        expect(queries).toHaveLength(3);
        // Let the child watchdog report a genuine hang before the test runner interrupts it.
      },
      RSC_WORKER_TIMEOUT_MS + 5000,
    );
  });
  it("adds the content of the requested category from its own detail read", async () => {
    const model = await homeModel("srouby");
    expect(calls.map(catalogOf)).toContainEqual({
      categorySlug: "srouby",
      fields: "card",
      includeCategories: false,
      includeCategoryContent: true,
      page: 1,
      pageSize: 24,
      sort: "name",
    });
    expect(model.getCategoryBySlug("srouby")).toMatchObject({
      description: "Popis srouby",
      heading: "Nadpis srouby",
      longDescription: "Velmi dlouhý popis kategorie",
    });
    // Navigation-only nodes have no content fields.
    expect(model.getCategoryBySlug("din-933")?.description).toBeUndefined();
    expect(model.getCategoryBySlug("din-933")?.imageSrc).toBeUndefined();
    expect(model.getProducts().map((p) => p.id)).toEqual(["p1"]);
  });
  it("reads a category's tree and its unfiltered first listing page in one owner read", async () => {
    const queryDefaults: CatalogQuery = {};
    // (Within one page render React's request cache also joins the two concurrent calls.)
    const model = await homeModel("srouby");
    const listing = await inRequest(() =>
      server.getCategoryListing({
        categorySlug: "srouby",
        page: 1,
        pageSize: 24,
        sort: "name",
      }),
    );
    await network.idle();
    const queries = calls.map(catalogOf);
    expect(queries.filter((call) => call.categorySlug === "srouby")).toHaveLength(1);
    expect(model.getCategoryBySlug("srouby")?.heading).toBe("Nadpis srouby");
    expect(listing.products.map((p) => p.id)).toEqual(["p1"]);
    // Another page or a filter is its own product read, without the tree.
    await inRequest(() =>
      server.getCategoryListing({
        categorySlug: "srouby",
        page: 2,
        pageSize: 24,
        sort: "name",
      }),
    );
    await inRequest(() =>
      server.getCategoryListing({ categorySlug: "srouby", pageSize: 24, sort: "price-asc" }),
    );
    expect(
      calls
        .map(catalogOf)
        .filter((call) => call.categorySlug === "srouby")
        .map(({ includeCategories, page, sort }) => ({ includeCategories, page, sort })),
    ).toEqual([
      { includeCategories: false, page: 1, sort: "name" },
      { includeCategories: false, page: 2, sort: "name" },
      { includeCategories: false, page: queryDefaults.page, sort: "price-asc" },
    ]);
  });
  it("shows a category edit on the first read 2 s after the save", async () => {
    rstest.useFakeTimers({ toFake: ["Date"] });
    const first = await homeModel("srouby");
    expect(first.getCategoryBySlug("srouby")?.longDescription).toBe("Velmi dlouhý popis kategorie");
    answer = () => ({
      categories: [category("srouby", "root", "srouby", true)].map((node) => ({
        ...node,
        longDescription: "Fresh source content",
      })),
      products: [product("p2")],
      revision: 6,
    });
    rstest.advanceTimersByTime(2000);
    const freshModel = await homeModel("srouby");
    expect(freshModel.getCategoryBySlug("srouby")?.longDescription).toBe("Fresh source content");
    const listing = await inRequest(() =>
      server.getCategoryListing({ categorySlug: "srouby", pageSize: 24 }),
    );
    expect(listing.products.map(({ id }) => id)).toEqual(["p2"]);
  });

  it("reads product detail in full and listings as cards", async () => {
    await inRequest(() => server.getCatalogPage({ pageSize: 1, slug: "p1" }, { fields: "full" }));
    await inRequest(() => server.getCatalogPage({ categorySlug: "srouby", pageSize: 24 }));
    const products = calls.map(catalogOf).filter((call) => call.includeCategories === false);
    expect(products.map((call) => call.fields)).toEqual(["full", "card"]);
  });
  it("reads the cart's products fresh, in full, with only the cart's variants", async () => {
    await inRequest(() =>
      server.readCartProducts([
        { productId: "p1", variantId: "v1" },
        { productId: "p1", variantId: "v2" },
        { productId: "p2" },
      ]),
    );
    await inRequest(() => server.readCartProducts([{ productId: "p1", variantId: "v1" }]));
    expect(calls.map(catalogOf)).toEqual([
      {
        fields: "full",
        includeCategories: false,
        pageSize: 2,
        productIds: ["p1", "p2"],
        variantIds: ["v1", "v2"],
      },
      {
        fields: "full",
        includeCategories: false,
        pageSize: 1,
        productIds: ["p1"],
        variantIds: ["v1"],
      },
    ]);
  });
  it("ships only the slim navigation to the layout: no products, no deep categories", async () => {
    const snapshot = await inRequest(() => server.getShellSnapshot());
    expect(calls.map(catalogOf)).toEqual([{ includeCategories: true, mode: "categories" }]);
    expect(snapshot.catalog.products).toEqual([]);
    expect(snapshot.categories.categories.map((c) => c.id)).toEqual(["other", "root", "srouby"]);
    expect(snapshot.categories.categories.find(({ id }) => id === "root")).toEqual({
      hasChildren: true,
      id: "root",
      imageAlt: "nerezovy-spojovaci-material",
      imageSrc: "/akros/products/product-02.jpg",
      name: "nerezovy-spojovaci-material",
      parentId: null,
      position: 1,
      slug: "nerezovy-spojovaci-material",
    });
    // A category page adds only its own trail and the children of each trail level.
    const branch = await inRequest(() => server.getCategoryBranch("din-933"));
    expect(branch.map((c) => c.id)).toEqual(["din", "din-a2"]);
    expect(branch[0]).not.toHaveProperty("longDescription");
  });
  it("opens a category without a listed product, which the navigation leaves out, with its trail", async () => {
    const empty = [
      category("empty", "srouby", "empty", false),
      category("empty-a2", "empty", "empty-a2", true),
    ];
    answer = (catalog) => ({
      categories:
        catalog.categorySlug === "empty-a2"
          ? [...tree.filter(({ id }) => id === "root" || id === "srouby"), ...empty]
          : tree,
      homepageFeaturedProductIds: [],
      page: 1,
      pageSize: 24,
      products: [],
      revision: 5,
      total: 0,
    });
    const model = await inRequest(() => server.getNavigationModel("empty-a2"));
    const node = model.getCategoryBySlug("empty-a2");
    expect(node && model.getCategoryTrail(node).map(({ id }) => id)).toEqual([
      "root",
      "srouby",
      "empty",
      "empty-a2",
    ]);
    const branch = await inRequest(() => server.getCategoryBranch("empty-a2"));
    expect(branch.map(({ id }) => id)).toEqual(expect.arrayContaining(["empty", "empty-a2"]));
    calls.length = 0;
    await inRequest(() => server.getNavigationModel("din-933"));
    expect(calls.map(catalogOf).filter((query) => query.includeCategoryContent === true)).toEqual(
      [],
    );
    const missing = await inRequest(() => server.getNavigationModel("neexistuje"));
    expect(missing.getCategoryBySlug("neexistuje")).toBeUndefined();
  });
  it("maps storefront sections to owner labels and merges promotion reads", async () => {
    answer = (catalog) => ({
      categories: catalog.includeCategories === true ? tree : [],
      homepageFeaturedProductIds: [],
      products:
        catalog.label === "action"
          ? [product("p-action"), product("p-both")]
          : [product("p-both"), product("p-sale")],
      revision: 5,
    });
    const page = await inRequest(() => server.getCatalogPage({ flag: "promotion", pageSize: 48 }));
    const sent = calls.map(catalogOf).filter((call) => call.includeCategories === false);
    expect(sent).toEqual([
      { fields: "card", includeCategories: false, label: "action", pageSize: 48 },
      { fields: "card", includeCategories: false, label: "sale", pageSize: 48 },
    ]);
    expect(page.products.map((p) => p.id)).toEqual(["p-action", "p-both", "p-sale"]);
    await inRequest(() => server.getCatalogPage({ flag: "new", pageSize: 48 }));
    expect(calls.map(catalogOf).findLast((query) => query.includeCategories === false)).toEqual({
      fields: "card",
      includeCategories: false,
      label: "new",
      pageSize: 48,
    });
  });
});
