// @rstest-environment happy-dom
import "@app/shared-contracts/testing/http-double";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Schema, Struct } from "effect";
import { renderToReadableStream } from "react-dom/server";
import ProductPage from "../src/app/[locale]/produkt/[slug]/page";
import type { CatalogResponseSchema } from "../src/ontos/catalog-model";
import { getDictionary } from "../src/i18n";
import {
  STOREFRONT_API_PATH,
  TEST_ACCESS_TOKEN,
  TOKEN_PATH,
  storefrontClientEnvironment,
} from "./support/owner-relay";

const tenantId = "70000000-0000-4000-8000-000000000099";
const legalEntityId = "71000000-0000-4000-8000-000000000099";
const marketId = "72000000-0000-4000-8000-000000000099";
const product = {
  availability: "IN_STOCK",
  categoryId: "shirts",
  grossPriceMinor: 1200,
  id: "current",
  name: "Current owner shirt",
  slug: "current-shirt",
};
const category = { id: "shirts", name: "Shirts", parentId: null, slug: "shirts" };
const marketCatalog = {
  associations: [
    {
      channel: "B2C",
      effectivePeriod: { startsAt: "2020-01-01T00:00:00Z" },
      marketRef: { resourceId: marketId },
      sellingLegalEntityRef: { resourceId: legalEntityId },
      storefrontRef: { appId: "n1-storefront", tenantId },
    },
  ],
  markets: [
    {
      effectivePeriod: { startsAt: "2020-01-01T00:00:00Z" },
      lifecycle: "ACTIVE",
      marketCode: "N1",
      marketRef: { resourceId: marketId },
      sellingLegalEntityRef: { resourceId: legalEntityId },
      supportedLocales: ["cs-CZ", "en-GB"],
    },
  ],
};
const CatalogQuery = Schema.Struct({
  categorySlug: Schema.optionalKey(Schema.String),
  featured: Schema.optionalKey(Schema.Boolean),
  mode: Schema.optionalKey(Schema.String),
  page: Schema.optionalKey(Schema.Int),
  slug: Schema.optionalKey(Schema.String),
});
const GatewayRead = Schema.Struct({
  query: Schema.Struct({
    view: Schema.optionalKey(Schema.Struct({ storefrontCatalog: CatalogQuery })),
  }),
  readName: Schema.String,
});
let products: typeof CatalogResponseSchema.Encoded.products = [product];
let related: typeof CatalogResponseSchema.Encoded.products = [product];
let relatedStatus = 200;
let relatedGate: Promise<null> | null = null;
const reads: (typeof CatalogQuery.Type)[] = [];
let previousInterceptor: typeof window.happyDOM.settings.fetch.interceptor;
beforeAll(() => {
  // Exercise getCatalog, configuration, market admission and gateway decoding, not an internal catalog replacement.
  previousInterceptor = window.happyDOM.settings.fetch.interceptor;
  window.happyDOM.settings.fetch.interceptor = {
    beforeAsyncRequest: async ({ request, window }) => {
      if (request.url === `https://shell.example${TOKEN_PATH}`) {
        return window.Response.json({ access_token: TEST_ACCESS_TOKEN, expires_in: 3600 });
      }
      // The edge's governed reads, answered as the edge answers them.
      const route = request.url.replace(`https://shell.example${STOREFRONT_API_PATH}`, "");
      const read = Schema.decodeUnknownSync(GatewayRead)({
        query: await request.json(),
        readName: route === "/catalog-reads/market-catalog" ? "current-market-catalog" : route,
      });
      if (read.readName === "current-market-catalog") {
        return window.Response.json(marketCatalog);
      }
      expect(read.readName).toBe("/currency-aware/merchandise/records");
      const query = read.query.view?.storefrontCatalog;
      if (query === undefined) {
        throw new Error("Expected a storefront catalog query");
      }
      // The catalogue revision head read (no market, no products) is not a catalogue read.
      if (query.mode !== "categories") {
        reads.push(query);
      }
      if (query.categorySlug !== undefined) {
        await relatedGate;
      }
      return window.Response.json(
        {
          categories: [category],
          market: { configured: true, currency: "CZK", marketId },
          products: query.categorySlug === undefined ? products : related,
        },
        { status: query.categorySlug === undefined ? 200 : relatedStatus },
      );
    },
  };
});
afterAll(() => {
  window.happyDOM.settings.fetch.interceptor = previousInterceptor;
});
beforeEach(() => {
  rs.stubEnv("ONTOS_STOREFRONT_CLIENT_ID", storefrontClientEnvironment.ONTOS_STOREFRONT_CLIENT_ID);
  rs.stubEnv(
    "ONTOS_STOREFRONT_CLIENT_SECRET",
    storefrontClientEnvironment.ONTOS_STOREFRONT_CLIENT_SECRET,
  );
  rs.stubEnv("ONTOS_STOREFRONT_TENANT_ID", tenantId);
  rs.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  rs.stubEnv("ONTOS_SHELL_URL", "https://shell.example");
  reads.length = 0;
  products = [product];
  related = [product];
  relatedStatus = 200;
  relatedGate = null;
});
afterEach(() => {
  rs.unstubAllEnvs();
});
const renderPage = (locale = "cs", variantId?: string | string[]) =>
  ProductPage({
    params: Promise.resolve({ locale, slug: product.slug }),
    searchParams: Promise.resolve(variantId === undefined ? {} : { variantId }),
  });
const htmlFor = async (view: Awaited<ReturnType<typeof renderPage>>) => {
  const stream = await renderToReadableStream(view);
  await stream.allReady;
  return await new Response(stream).text();
};
const page = async (locale = "cs", variantId?: string | string[]) =>
  await htmlFor(await renderPage(locale, variantId));

describe("PDP owner-backed route boundary", () => {
  it.each(["cs", "en"])(
    "excludes the current product and bounds real category results in %s",
    async (locale) => {
      related = [
        product,
        ...Array.from({ length: 6 }, (_, index) => ({
          ...product,
          id: `related-${index}`,
          name: `Related owner shirt ${index}`,
          slug: `related-shirt-${index}`,
        })),
      ];
      const html = await page(locale);
      // The category tree comes from the layout's featured read, not from the product read.
      expect(reads).toEqual([
        { slug: product.slug },
        { featured: true },
        { categorySlug: category.slug, page: 1 },
      ]);
      expect(html).toContain(`href="/${locale}/produkt/related-shirt-0"`);
      expect(html).toContain(`href="/${locale}/produkt/related-shirt-3"`);
      expect(html).not.toContain(`href="/${locale}/produkt/related-shirt-4"`);
      expect(html).not.toContain(`href="/${locale}/produkt/current-shirt"`);
      expect(html).not.toContain(getDictionary(locale).empty);
    },
  );
  it("returns the product page while its related catalog is still pending", async () => {
    const gate = Promise.withResolvers<null>();
    relatedGate = gate.promise;
    try {
      const view = await renderPage();
      gate.resolve(null);
      const html = await htmlFor(view);
      expect(html).toContain(product.name);
      expect(html).toContain('aria-labelledby="product-related-heading"');
    } finally {
      gate.resolve(null);
    }
  });
  it.each(["cs", "en"])(
    "does not claim an empty category when its owner read fails in %s",
    async (locale) => {
      relatedStatus = 403;
      const html = await page(locale);
      expect(html).toContain(product.name);
      expect(html).toContain(getDictionary(locale).categoryLoadFailed);
      expect(html).not.toContain(getDictionary(locale).empty);
    },
  );
  it("shows empty only after a successful category read with no other product", async () => {
    expect(await page()).toContain(getDictionary("cs").empty);
    expect(reads).toHaveLength(3);
  });
  it.each([undefined, "missing-category"])(
    "does not substitute an unfiltered read for missing category %s",
    async (categoryId) => {
      products = [
        categoryId === undefined
          ? Struct.omit(product, ["categoryId"])
          : { ...product, categoryId },
      ];
      const html = await page();
      expect(reads).toEqual([{ slug: product.slug }, { featured: true }]);
      expect(html).not.toContain('aria-labelledby="product-related-heading"');
      expect(html).not.toContain(getDictionary("cs").empty);
    },
  );
  it.each([{ selector: [] }, { selector: ["variant"] }, { selector: ["first", "second"] }])(
    "rejects a plural selector before a related read: %j",
    async ({ selector }) => {
      await expect(page("cs", selector)).rejects.toMatchObject({
        digest: "NEXT_HTTP_ERROR_FALLBACK;404",
      });
      expect(reads).toEqual([{ slug: product.slug }, { featured: true }]);
    },
  );
  it("allows a generic owner variant without a query but blocks an explicit unknown selector", async () => {
    products = [
      {
        ...Struct.omit(product, ["categoryId"]),
        variantRecords: [
          {
            active: true,
            attributes: "",
            availability: "IN_STOCK",
            grossPriceMinor: 1210,
            id: "owner-variant",
            name: product.name,
            sku: "OWNER",
            stockOnHand: 2,
          },
        ],
        variantSummary: { count: 1, minGrossPriceMinor: 1210, stockOnHand: 2 },
      },
    ];
    const implicit = await page();
    expect(implicit).toContain('role="spinbutton"');
    expect(implicit).toContain("variantIds=owner-variant");
    expect(implicit).not.toContain(getDictionary("cs").selectVariant);
    const unknown = await page("cs", "unknown-owner-variant");
    expect(unknown).toContain(getDictionary("cs").selectVariant);
    expect(unknown).not.toContain('role="spinbutton"');
    expect(unknown).not.toContain("variantIds=");
  });
});
