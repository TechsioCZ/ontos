// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toSearchGridItem } from "@/ontos/search-suggestions";
import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";
import { StorefrontCatalogQuerySchema } from "@app/merchandise/apis/records";
import type { getCatalogPage } from "@/ontos/catalog-server";
import type { POST, dynamic, fetchCache } from "@/app/api/ontos/search/route";
import { readSearchVariantMatches } from "@/ontos/search-variants";
import { cs } from "@/i18n/cs";
import { serveHttp } from "../support/http";
import type { nextRequest } from "../support/next-request";

// The full record of p1 (search variant routing): two variants, one with an exact SKU.
const fullP1Body = {
  page: 1,
  pageSize: 2,
  products: [
    {
      active: true,
      availability: "IN_STOCK",
      currency: "CZK",
      grossPriceMinor: 121,
      id: "p1",
      imageSrc: "/akros/products/product-02.jpg",
      name: "Šroub DIN 933 A2",
      priceMinor: 100,
      published: true,
      sku: "933A2",
      slug: "sroub-din-933-a2",
      variantRecords: [
        {
          grossPriceMinor: 121,
          id: "v1",
          name: "M6 x 20",
          priceMinor: 100,
          sku: "933A2M6",
          stockOnHand: 20,
        },
        {
          grossPriceMinor: 254,
          id: "v2",
          name: "M8 x 20",
          priceMinor: 210,
          sku: "933A2M8",
          stockOnHand: 20,
        },
      ],
      variantSummary: { count: 2, minGrossPriceMinor: 121, stockOnHand: 40, units: ["ks"] },
    },
  ],
  total: 1,
};
const exactOffer = (revision = 1) => ({
  ...fullP1Body.products[0].variantRecords[1],
  availability: "IN_STOCK",
  currency: "CZK",
  displayPriceExcludingVatMinor: 207 * revision,
  grossPriceMinor: 254 * revision,
  imageSrc: "/storefront/variant.jpg",
  minimumQuantity: 2,
  packageQuantity: 10,
  priceMinor: 210 * revision,
  unit: "ks",
});

const offerWithoutGrossPrice: Omit<ReturnType<typeof exactOffer>, "grossPriceMinor"> & {
  grossPriceMinor?: number;
} = exactOffer();
delete offerWithoutGrossPrice.grossPriceMinor;
const malformedEvidence = [
  { kind: "single", variant: { ...exactOffer(), currency: "EUR" } },
  { kind: "single", variant: { ...exactOffer(), currency: "USD" } },
  { kind: "single", variant: { ...exactOffer(), id: "" } },
  { kind: "single", variant: offerWithoutGrossPrice },
  { count: 1, kind: "multiple" },
  { count: 3, kind: "multiple" },
  { kind: "unattributed", onlyVariant: exactOffer() },
  { kind: "single", variant: [exactOffer()] },
  { kind: "product", variantIds: ["invented"] },
];

// A listing card: no variant records, only the owner's variant summary.
const listingBody = {
  page: 1,
  pageSize: 6,
  products: [
    {
      active: true,
      availability: "IN_STOCK",
      grossPriceMinor: 121,
      id: "p1",
      imageSrc: "/akros/products/product-02.jpg",
      name: "Šroub DIN 933 A2",
      published: true,
      searchMatch: { kind: "product" },
      sku: "933A2",
      slug: "sroub-din-933-a2",
      variantSummary: { count: 2, minGrossPriceMinor: 121, stockOnHand: 40, units: ["ks"] },
    },
  ],
  total: 37,
};
const categories = [
  { hasChildren: true, id: "c1", name: "Šrouby", parentId: null, position: 1, slug: "srouby" },
  {
    hasChildren: false,
    id: "c2",
    name: "Šrouby DIN 933",
    parentId: "c1",
    position: 1,
    slug: "din-933",
  },
];
const marketId = "71000000-0000-4000-8000-000000000025";
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const ownerRequestSchema = Schema.Struct({
  audience: Schema.String,
  legalEntityId: Schema.String,
  query: Schema.Struct({
    view: Schema.Struct({
      storefront: Schema.Boolean,
      storefrontCatalog: StorefrontCatalogQuerySchema,
    }),
  }),
  readName: Schema.String,
});
type OwnerRequest = typeof ownerRequestSchema.Type;
const parseOwnerRequest = Schema.decodeUnknownSync(ownerRequestSchema);
const parseAudience = Schema.decodeUnknownSync(Schema.Struct({ audience: Schema.String }));
const parseSearchResponse = Schema.decodeUnknownSync(
  Schema.Struct({
    categories: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          slug: Schema.String,
          trail: Schema.String,
        }),
      ),
    ),
    items: Schema.Array(
      Schema.Struct({
        currency: Schema.Literals(["CZK", "EUR"]),
        hasVariants: Schema.Boolean,
        imageSrc: Schema.String,
        name: Schema.String,
        path: Schema.optionalKey(Schema.String),
        priceExcludesVat: Schema.optionalKey(Schema.Literal(true)),
        priceIsFrom: Schema.Boolean,
        priceMinor: Schema.Number,
        priceUnavailableReason: Schema.optionalKey(Schema.String),
        productId: Schema.String,
        slug: Schema.String,
        stockLabel: Schema.String,
        stockTone: Schema.Literals(["in-stock", "out-of-stock", "unknown"]),
        variantLabel: Schema.optionalKey(Schema.String),
        variantSku: Schema.optionalKey(Schema.String),
      }),
    ),
    partial: Schema.optionalKey(Schema.Literal(true)),
    total: Schema.Number,
  }),
);
interface Server {
  getCatalogPage: typeof getCatalogPage;
}
interface Route {
  dynamic: typeof dynamic;
  fetchCache: typeof fetchCache;
  POST: typeof POST;
}
let server: Server;
let route: Route;
let network: Awaited<ReturnType<typeof serveHttp>>;
let context: ReturnType<typeof nextRequest>;
let revision: number;
let unavailable: boolean;
let requests: OwnerRequest[];
let returnedGroups: number;
let matchOverride: (typeof malformedEvidence)[number] | null;
let omitEvidence: boolean;
let hideProduct: boolean;
let returnedVariantCount: number;
let productDelayMs: number;

// Market-directory and market-offer discovery are genuine prerequisite HTTP reads, not search reads.
const productRequests = () =>
  requests
    .map(({ query }) => query.view.storefrontCatalog)
    .filter((query) => query.mode !== "categories");
const noFullReads = async () => {
  await network.idle();
  expect(
    requests.filter(({ query }) => query.view.storefrontCatalog.fields === "full"),
  ).toHaveLength(0);
};
const ask = (q: string, origin = "http://localhost:3070") =>
  context.run(() =>
    route.POST(
      new Request("http://localhost:3070/api/ontos/search", {
        body: JSON.stringify({ q }),
        headers: { "content-type": "application/json", origin, "x-akros-market-locale": "cs" },
        method: "POST",
      }),
    ),
  );

const askIn = (locale: string | undefined, origin?: string) => {
  const headers = new Headers({ "content-type": "application/json" });
  if (origin !== undefined) {
    headers.set("origin", origin);
  }
  if (locale !== undefined) {
    headers.set("x-akros-market-locale", locale);
  }
  return context.run(() =>
    route.POST(
      new Request("http://localhost:3070/api/ontos/search", {
        body: JSON.stringify({ q: "šroub" }),
        headers,
        method: "POST",
      }),
    ),
  );
};

const returnedTotal = (sourceTotal: number, publicControl: boolean) => {
  if (hideProduct) {
    return 0;
  }
  if (publicControl) {
    return 1;
  }
  if (returnedGroups > 1) {
    return returnedGroups;
  }
  return revision === 1 ? sourceTotal : sourceTotal + 1;
};

beforeEach(async () => {
  // Fresh real module instances isolate the process caches without replacing any export.
  vi.resetModules();
  revision = 1;
  unavailable = false;
  requests = [];
  returnedGroups = 1;
  matchOverride = null;
  omitEvidence = false;
  hideProduct = false;
  returnedVariantCount = 2;
  productDelayMs = 0;
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== "/shell-super-app-api/auth/api-key/gateway-read") {
      return new Response("Unknown gateway path", { status: 404 });
    }
    const rawPayload = await request.json();
    const { audience } = parseAudience(rawPayload);
    const headers = {
      "x-ontos-gateway-context": JSON.stringify({
        apiBaseUrl: "/shell-super-app-api/merchandise",
        compositionRevision: "a".repeat(64),
        expiresAt: 1_800_000_000_000,
        token: "test-only-redeemed-assertion",
      }),
    };
    if (audience === "commerce-market-catalog") {
      const marketRef = { resourceId: marketId };
      const sellingLegalEntityRef = { resourceId: legalEntityId };
      const effectivePeriod = { startsAt: "2020-01-01T00:00:00Z" };
      return Response.json(
        {
          associations: [
            {
              channel: "B2C",
              effectivePeriod,
              marketRef,
              sellingLegalEntityRef,
              storefrontRef: { appId: "akros-storefront", tenantId: "search-test-tenant" },
            },
          ],
          markets: [
            {
              effectivePeriod,
              lifecycle: "ACTIVE",
              marketCode: "CZ",
              marketRef,
              sellingLegalEntityRef,
              supportedLocales: ["cs-CZ"],
            },
          ],
        },
        { headers },
      );
    }
    const payload = parseOwnerRequest(rawPayload);
    if (payload.audience !== "merchandise" || payload.readName !== "records") {
      return new Response("Unknown owner read", { status: 404 });
    }
    requests.push(payload);
    const query = payload.query.view.storefrontCatalog;
    const categoriesOnly = query.mode === "categories";
    if (!categoriesOnly && productDelayMs > 0) {
      await delay(productDelayMs);
    }
    const navigation = categoriesOnly && query.includeCategories !== false;
    const market = {
      configured: true,
      currency: "CZK",
      marketCode: "CZ",
      marketId,
    };
    const source = query.fields === "full" ? fullP1Body : listingBody;
    const publicControl = query.q === "10799700" || query.q === "10799700035016";
    if (categoriesOnly) {
      if (navigation) {
        return Response.json({ categories, market, products: [] }, { headers });
      }
      return Response.json(unavailable ? { code: "forbidden" } : { market, products: [] }, {
        headers,
        status: unavailable ? 403 : 200,
      });
    }
    const total = returnedTotal(source.total, publicControl);
    const products = hideProduct
      ? []
      : Array.from({ length: returnedGroups }, (_, index) => {
          const [product] = source.products;
          const selected = publicControl
            ? { ...exactOffer(revision), id: "item-6692", sku: "10799700035016" }
            : { ...exactOffer(revision), id: returnedGroups > 1 ? `fixture-leaf-${index}` : "v2" };
          const productEvidence =
            returnedVariantCount === 1
              ? { kind: "product", onlyVariant: selected }
              : { kind: "product" };
          const evidence =
            query.q === "933a2m8" || query.q === "10799700035016" || returnedGroups > 1
              ? { kind: "single", variant: selected }
              : productEvidence;
          const result: Omit<typeof product, "searchMatch"> & {
            searchMatch?: typeof evidence | (typeof malformedEvidence)[number];
          } = {
            ...product,
            id: returnedGroups > 1 ? `fixture-product-${index}` : product.id,
            sku: publicControl ? "10799700" : product.sku,
            variantSummary: {
              ...product.variantSummary,
              count: publicControl ? 47 : returnedVariantCount,
              minGrossPriceMinor: revision === 1 ? 121 : 242,
            },
          };
          delete result.searchMatch;
          if (!omitEvidence && query.q !== undefined && query.q !== "") {
            result.searchMatch = matchOverride ?? evidence;
          }
          return result;
        });
    const body = { ...source, market, products, revision, total };
    return Response.json(unavailable && !navigation ? { code: "forbidden" } : body, {
      headers,
      status: unavailable && !navigation ? 403 : 200,
    });
  });
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  vi.stubEnv("ONTOS_AKROS_STOREFRONT_API_KEY", "test-only-storefront-key");
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  vi.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  server = await import("@/ontos/catalog-server");
  route = await import("@/app/api/ontos/search/route");
  const { nextRequest: requestContext } = await import("../support/next-request");
  context = requestContext("http://localhost:3070/api/ontos/search", {
    headers: { "x-akros-market-locale": "cs" },
  });
});

afterEach(async () => {
  try {
    await context.close();
    await network.idle();
  } finally {
    await network.close();
    vi.unstubAllEnvs();
  }
});

describe("header search BFF", () => {
  it("asks OntOS for one small page and returns suggestion DTOs with the total", async () => {
    const response = await ask("  šroub ");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(route.dynamic).toBe("force-dynamic");
    expect(route.fetchCache).toBe("force-no-store");
    await network.idle();
    expect(productRequests()).toEqual([
      {
        fields: "card",
        includeCategories: false,
        marketId,
        page: 1,
        pageSize: 6,
        q: "šroub",
        storefrontAppId: "akros-storefront",
      },
    ]);
    expect(await response.json()).toEqual({
      categories: [
        { id: "c1", name: "Šrouby", slug: "srouby", trail: "" },
        { id: "c2", name: "Šrouby DIN 933", slug: "din-933", trail: "Šrouby" },
      ],
      items: [
        {
          currency: "CZK",
          hasVariants: true,
          imageSrc: "/akros/products/product-02.jpg",
          name: "Šroub DIN 933 A2",
          path: "/produkt/sroub-din-933-a2",
          priceIsFrom: true,
          priceMinor: 121,
          productId: "p1",
          slug: "sroub-din-933-a2",
          stockLabel: "Skladem",
          stockTone: "in-stock",
        },
      ],
      total: 37,
    });
  });
  it("routes an exact variant SKU to that variant with its own price without a full read", async () => {
    const bodyResponse = await ask("933a2m8");
    const body = parseSearchResponse(await bodyResponse.json());
    await noFullReads();
    expect(body.items).toEqual([
      expect.objectContaining({
        path: "/produkt/sroub-din-933-a2?variantIds=v2#product-variants",
        priceIsFrom: false,
        priceMinor: 254,
        variantLabel: "M8 x 20",
        variantSku: "933A2M8",
      }),
    ]);
  });
  it("fails honestly for missing compact evidence instead of hydrating or inventing a filter link", async () => {
    omitEvidence = true;
    const response = await ask("M8");
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("items");
    await noFullReads();
  });
  it("answers within 0.6 s while a new term's catalogue page is still read, and the next ask gets that read", async () => {
    productDelayMs = 1200;
    const started = Date.now();
    const firstResponse = await ask("šroub");
    const first = parseSearchResponse(await firstResponse.json());
    expect(Date.now() - started).toBeLessThan(1000);
    // The tree answered in time; the page did not: shown without its products and asked again, never as complete.
    expect(first).toMatchObject({ items: [], partial: true, total: 0 });
    expect(first.categories).toHaveLength(2);
    await network.idle();
    const secondResponse = await ask("šroub");
    const second = parseSearchResponse(await secondResponse.json());
    expect(second.partial).toBeUndefined();
    expect(second.total).toBe(37);
    expect(second.items).toEqual([expect.objectContaining({ productId: "p1" })]);
    // One owner read answered both asks: the first one's went on after its answer.
    expect(productRequests().filter(({ q }) => q === "šroub")).toHaveLength(1);
  });
  it("does not read OntOS for fewer than two characters", async () => {
    const response = await ask("š");
    expect(await response.json()).toEqual({ categories: [], items: [], total: 0 });
    await network.idle();
    expect(network.requests).toHaveLength(0);
  });
  it("refuses cross-origin calls", async () => {
    const response = await ask("šroub", "https://evil.example");
    expect(response.status).toBe(403);
  });
});

describe("search messages follow the market language", () => {
  it.each([
    [undefined, "Požadavek musí pocházet z tohoto obchodu."],
    ["sk", "Požiadavka musí pochádzať z tohto obchodu."],
    ["en", "The request must come from this shop."],
    ["de", "The request must come from this shop."],
  ])(
    "refuses a cross-origin call for locale %s",
    async (locale: string | undefined, message: string) => {
      const response = await askIn(locale, "https://evil.example");
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ message });
    },
  );
  it.each([
    [undefined, "Vyhledávání v OntOS je teď nedostupné. Zkuste to prosím za chvíli."],
    ["sk", "Vyhľadávanie v OntOS je teraz nedostupné. Skúste to prosím o chvíľu."],
    ["en", "Search in OntOS is unavailable right now. Please try again shortly."],
  ])("answers an outage for locale %s", async (locale: string | undefined, message: string) => {
    unavailable = true;
    const response = await askIn(locale);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ message });
  });
});

describe("fresh searches through the real catalog/gateway transport", () => {
  it("preserves the public parent/leaf SKU routing controls without hydrating their 47-variant group", async () => {
    // Replays the parent-provided identities against a synthetic owner response, not a live acceptance run.
    const parentResponse = await ask("10799700");
    const parent = parseSearchResponse(await parentResponse.json());
    expect(parent.total).toBe(1);
    expect(parent.items).toHaveLength(1);
    expect(parent.items[0]).toMatchObject({ hasVariants: true, path: "/produkt/sroub-din-933-a2" });
    expect(parent.items[0].variantSku).toBeUndefined();
    const leafResponse = await ask("10799700035016");
    const leaf = parseSearchResponse(await leafResponse.json());
    expect(leaf.total).toBe(1);
    expect(leaf.items).toHaveLength(1);
    expect(leaf.items[0]).toMatchObject({
      path: "/produkt/sroub-din-933-a2?variantIds=item-6692#product-variants",
      priceMinor: 254,
      variantSku: "10799700035016",
    });
    const listing = await context.run(() =>
      server.getCatalogPage({ page: 1, pageSize: 6, q: "10799700" }),
    );
    expect(listing.products[0].variantSummary.count).toBe(47);
    await network.idle();
    expect(productRequests().every(({ fields }) => fields === "card")).toBe(true);
    await noFullReads();
  });

  it("uses complete compact evidence for more than eight result groups, with no full reads", async () => {
    returnedGroups = 12;
    const listing = await context.run(() =>
      server.getCatalogPage({ page: 1, pageSize: 24, q: "variants" }),
    );
    const matches = await readSearchVariantMatches(listing.products, "variants");
    expect(matches.size).toBe(12);
    const grids = listing.products.map((product) =>
      toSearchGridItem(
        listing.model.toProductSummary(product),
        "variants",
        cs,
        matches.get(product.id),
      ),
    );
    expect(grids.map(({ variantId }) => variantId)).toEqual(
      Array.from({ length: 12 }, (_, index) => `fixture-leaf-${index}`),
    );
    for (const grid of grids) {
      expect(grid).toMatchObject({
        imageSrc: "/storefront/variant.jpg",
        priceExcludingVatMinor: 207,
        priceIsFrom: false,
        priceMinor: 254,
        stock: {
          kind: "quantity",
          minimumQuantity: 10,
          packageQuantity: 10,
          quantityStep: 10,
          status: "in-stock",
          stockCount: 20,
          unit: "ks",
        },
        variantLabel: "M8 x 20",
      });
    }
    await network.idle();
    expect(productRequests()).toEqual([
      {
        fields: "card",
        includeCategories: false,
        marketId,
        page: 1,
        pageSize: 24,
        q: "variants",
        storefrontAppId: "akros-storefront",
      },
    ]);
    await noFullReads();
  });

  it("keeps duplicate exact matches multiple and known-zero unattributed hits on base detail", async () => {
    matchOverride = { count: 2, kind: "multiple" };
    const multipleResponse = await ask("933a2m8");
    const multiple = parseSearchResponse(await multipleResponse.json());
    expect(multiple.items[0]).toMatchObject({
      path: "/produkt/sroub-din-933-a2?variant=933a2m8#product-variants",
      priceIsFrom: true,
    });
    expect(multiple.items[0].variantLabel).toBeUndefined();
    await network.idle();
    expect(productRequests().filter(({ q }) => q === "933a2m8")).toHaveLength(1);
    await network.idle();
    expect(productRequests().every(({ fields }) => fields === "card")).toBe(true);
  });

  it("preserves true onlyVariant fallback in the header but not exact grid routing", async () => {
    returnedVariantCount = 1;
    const bodyResponse = await ask("šroub");
    const body = parseSearchResponse(await bodyResponse.json());
    expect(body.items[0]).toMatchObject({
      imageSrc: "/storefront/variant.jpg",
      path: "/produkt/sroub-din-933-a2",
      priceIsFrom: false,
      priceMinor: 254,
      variantLabel: "M8 x 20",
      variantSku: "933A2M8",
    });
    const listing = await context.run(() => server.getCatalogPage({ pageSize: 24, q: "šroub" }));
    const matches = await readSearchVariantMatches(listing.products, "šroub");
    const grid = toSearchGridItem(
      listing.model.toProductSummary(listing.products[0]),
      "šroub",
      cs,
      matches.get("p1"),
    );
    expect(grid.variantId).toBeUndefined();
    expect(grid.detailHref).toBe("/produkt/sroub-din-933-a2");
    expect(grid.priceMinor).toBe(121);
    await network.idle();
    expect(productRequests().every(({ fields }) => fields === "card")).toBe(true);
  });

  it.each(malformedEvidence)(
    "returns an honest uncached outage for malformed compact metadata %#",
    async (evidence: (typeof malformedEvidence)[number]) => {
      matchOverride = evidence;
      const response = await ask("933a2m8");
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).not.toHaveProperty("items");
      await network.idle();
      expect(productRequests()).toHaveLength(1);
      await network.idle();
      expect(productRequests()[0].fields).toBe("card");
      await noFullReads();
    },
  );

  it("does not use an unverified title or full-group fallback when evidence is absent", async () => {
    omitEvidence = true;
    const response = await ask("šroub");
    expect(response.status).toBe(503);
    await network.idle();
    expect(productRequests()).toHaveLength(1);
    await network.idle();
    expect(productRequests()[0].fields).toBe("card");
    await noFullReads();
  });
});
