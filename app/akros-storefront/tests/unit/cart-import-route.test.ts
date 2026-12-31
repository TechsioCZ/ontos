import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { proxy } from "@/proxy";
import { POST } from "@/app/api/ontos/cart/import/route";
import { parseCartImportResolution } from "@/features/cart/cart-import-resolution";
import { clearSharedReads } from "@/ontos/shared-read";
import { cs } from "@/i18n/cs";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { serveHttp } from "../support/http";
import { suggestionRow } from "../support/suggestion-fixture";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { storefrontApiDouble } from "../support/storefront-api";
import { nextRequest } from "../support/next-request";

/** Variant `a` sells from 10 pieces in multiples of 10; `b` is sold out. */
const baseVariants = {
  a: {
    active: true,
    availability: "IN_STOCK",
    grossPriceMinor: 121,
    id: "a",
    minimumQuantity: 10,
    name: "M 6 × 20",
    orderQuantityMode: "MINIMUM_MULTIPLE",
    priceMinor: 100,
    priceTiers: [
      { minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 },
      { minimumQuantity: 100, priceExcludingVatMinor: 90, priceMinor: 109 },
    ],
    sku: "SKU-A",
    stockOnHand: 1000,
    unit: "ks",
  },
  b: {
    active: true,
    availability: "OUT_OF_STOCK",
    grossPriceMinor: 121,
    id: "b",
    minimumQuantity: 1,
    name: "M 8 × 20",
    priceMinor: 100,
    priceTiers: [{ minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 }],
    sku: "SKU-B",
    stockOnHand: 0,
    unit: "ks",
  },
  c: {
    active: true,
    availability: "IN_STOCK",
    grossPriceMinor: 121,
    id: "c",
    minimumQuantity: 10,
    name: "M 10 × 20",
    orderQuantityMode: "MINIMUM_MULTIPLE",
    priceMinor: 100,
    priceTiers: [{ minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 }],
    sku: "SKU-C",
    stockOnHand: 25,
    unit: "ks",
  },
  d: {
    active: true,
    availability: "IN_STOCK",
    grossPriceMinor: 121,
    id: "d",
    minimumQuantity: 10,
    name: "M 12 × 20",
    orderQuantityMode: "MINIMUM_MULTIPLE",
    packageQuantity: 200,
    priceMinor: 100,
    priceTiers: [{ minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 }],
    sku: "SKU-D",
    stockOnHand: 450,
    unit: "ks",
  },
};
const variants = {
  ...baseVariants,
  e: { ...baseVariants.c, id: "e", minimumQuantity: 50, sku: "00050", stockOnHand: 120 },
};
const product = {
  active: true,
  availability: "IN_STOCK",
  grossPriceMinor: 121,
  id: "p",
  imageSrc: "/akros/products/product-02.jpg",
  name: "Šrouby DIN 933",
  priceMinor: 100,
  published: true,
  sku: "GROUP-P",
  slug: "srouby",
  variantSummary: { count: 5, minGrossPriceMinor: 121, stockOnHand: 1595, units: ["ks"] },
  vatRate: 21,
};
const none = { count: 0, minGrossPriceMinor: null, stockOnHand: null, units: [] };
const decodeCatalogQuery = Schema.decodeUnknownSync(
  Schema.Struct({
    view: Schema.Struct({
      storefrontCatalog: Schema.Struct({
        mode: Schema.optionalKey(Schema.String),
        productIds: Schema.optionalKey(Schema.Array(Schema.String)),
        variantIds: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    }),
  }),
);

describe("POST /api/ontos/cart/import", () => {
  let memoryReads = 0;
  let outage = false;
  const cookie = "commerce-portal.session_token=synthetic";
  const subject = {
    counterpartyId: crypto.randomUUID(),
    permissions: ["counterparty.profile.read"],
    profileId: crypto.randomUUID(),
    state: "ACTIVE",
  };
  let approved = true;
  const channels = {
    ...activeMarketCatalog,
    associations: [
      ...activeMarketCatalog.associations,
      ...activeMarketCatalog.associations.map((entry) => ({
        ...entry,
        channel: "B2B",
        storefrontRef: { ...entry.storefrontRef, appId: "akros-b2b" },
      })),
    ],
  };
  const owners = storefrontApiDouble(
    (call, request) => {
      if (
        call.path === "/me" &&
        call.cookie === cookie &&
        request.headers.get("ontos-channel") === "B2B"
      ) {
        return Response.json({ counterparties: approved ? [subject] : [] });
      }
      return Response.json({ state: "anonymous" });
    },
    ownerDouble((owner) => {
      if (owner.owner === "commerce-market-catalog") {
        return Response.json(channels);
      }
      if (owner.owner === "merchandise" && owner.readName !== undefined) {
        const query = decodeCatalogQuery(owner.query).view.storefrontCatalog;
        if (query.mode === "suggestions") {
          memoryReads += 1;
          return outage
            ? Response.json({ code: "unavailable" }, { status: 500 })
            : Response.json({
                market: catalogMarket,
                products: [],
                revision: 1,
                suggestions: [
                  suggestionRow({ ...product, variants: Object.values(variants) }),
                  suggestionRow({
                    id: "s",
                    name: "Sada",
                    sku: "DIN 933 SADA",
                    text: "EAN 8591234567890",
                  }),
                  suggestionRow({ id: "s-2", name: "Sada", sku: "ISO 7 X" }),
                  suggestionRow({ id: "s-3", name: "Sada", sku: "ISO-7 X" }),
                ],
                total: 4,
              });
        }
        if (query.mode === "categories") {
          return Response.json({
            categories: [],
            market: catalogMarket,
            products: [],
            revision: 1,
          });
        }
        if (query.productIds?.includes("s") === true) {
          return Response.json({
            market: catalogMarket,
            products: [
              {
                ...baseVariants.c,
                currentPriceMinor: 100,
                id: "s",
                minimumQuantity: 1,
                name: "Sada",
                sku: "DIN 933 SADA",
                slug: "sada",
                variantSummary: none,
                vatRate: 21,
              },
            ],
            revision: 1,
          });
        }
        const records = Object.values(variants).filter(
          (variant) => query.variantIds?.includes(variant.id) === true,
        );
        return Response.json({
          market: catalogMarket,
          products:
            query.productIds?.includes("p") === true
              ? [{ ...product, variantRecords: records }]
              : [],
          revision: 1,
        });
      }
      return Response.json({ message: `Unexpected request: ${owner.path}` }, { status: 404 });
    }),
  );
  let network: Awaited<ReturnType<typeof serveHttp>>;
  const request = (
    body: { rows: { code: string; quantity: number; row: number }[] },
    origin?: string,
    signedIn = true,
  ) =>
    fetch(`${network.origin}/api/ontos/cart/import`, {
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        cookie: signedIn ? cookie : "",
        [MARKET_LOCALE_HEADER]: "cs",
        origin: origin ?? network.origin,
      },
      method: "POST",
    });

  beforeEach(async () => {
    clearSharedReads();
    approved = true;
    memoryReads = 0;
    outage = false;
    network = await serveHttp(async (incoming) => {
      if (new URL(incoming.url).pathname === "/api/ontos/cart/import") {
        const context = nextRequest(incoming.url, {
          body: await incoming.text(),
          headers: incoming.headers,
          method: incoming.method,
        });
        try {
          return await context.run(async () => {
            const admission = await proxy(context.request);
            return admission.headers.get("x-middleware-next") === "1"
              ? await POST(context.request)
              : admission;
          });
        } finally {
          await context.close();
        }
      }
      return await owners(incoming);
    });
    rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
    stubStorefrontClient();
    rstest.stubEnv("AKROS_B2B_CLIENT_ID", "business");
    rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "test-only");
    rstest.stubEnv("AKROS_B2B_HOSTS", new URL(network.origin).hostname);
  });

  afterEach(async () => {
    try {
      await network.close();
    } finally {
      rstest.unstubAllEnvs();
    }
  });

  it("rejects retail previews before reading the catalogue, even for signed-in shoppers", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    rstest.stubEnv("AKROS_B2B_HOSTS", "");
    const body = { rows: [{ code: "SKU-A", quantity: 1, row: 1 }] };
    await expect(request(body, undefined, false)).resolves.toHaveProperty("status", 404);
    await expect(request(body)).resolves.toHaveProperty("status", 404);
    expect(memoryReads).toBe(0);
  });

  it("checks company access again on each preview, even for the same file", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    const body = { rows: [{ code: "SKU-A", quantity: 1, row: 1 }] };
    await expect(request(body, undefined, false)).resolves.toHaveProperty("status", 401);
    expect(memoryReads).toBe(0);
    await expect(request(body)).resolves.toHaveProperty("status", 200);
    expect(memoryReads).toBe(1);
    approved = false;
    await expect(request(body)).resolves.toHaveProperty("status", 403);
    expect(memoryReads).toBe(1);
  });

  it("combines AKROS imports before rounding up, reprices the whole line and allows empty shelves", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    const response = await request({
      rows: [
        { code: "SKU-A", quantity: 50, row: 1 },
        { code: "sku-a", quantity: 41, row: 2 },
        { code: "SKU-B", quantity: 5, row: 3 },
        { code: "SKU-C", quantity: 51, row: 4 },
        { code: "SKU-D", quantity: 1.5, row: 5 },
      ],
    });
    const body = parseCartImportResolution(await response.json());
    expect(body?.rows).toMatchObject([
      { quantity: 100, requested: 91, rows: [1, 2], status: "adjusted" },
      { quantity: 5, requested: 5, status: "ok" },
      { quantity: 60, reason: "multiple", requested: 51 },
      { quantity: 0, requested: 1.5, status: "invalid" },
    ]);
    expect(body?.items).toMatchObject([
      { priceExcludingVatMinor: 90, quantity: 100, sku: "SKU-A" },
      { quantity: 5, sku: "SKU-B", stockCount: 0 },
      { quantity: 60, sku: "SKU-C", stockCount: 25 },
    ]);
  });

  it("sums duplicates before applying the step and keeps every unknown source row", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    const response = await request({
      rows: [
        { code: "00050", quantity: 60, row: 2 },
        { code: "00050", quantity: 40, row: 3 },
        { code: "UNKNOWN", quantity: 1, row: 4 },
        { code: "UNKNOWN", quantity: 2, row: 7 },
      ],
    });
    expect(parseCartImportResolution(await response.json())?.rows).toMatchObject([
      { code: "00050", quantity: 100, requested: 100, rows: [2, 3], status: "ok" },
      { code: "UNKNOWN", rows: [4, 7], status: "unknown" },
    ]);
    const adjusted = await request({ rows: [{ code: "00050", quantity: 101, row: 2 }] });
    expect(parseCartImportResolution(await adjusted.json())).toMatchObject({
      items: [{ priceExcludingVatMinor: 100, quantity: 150, sku: "00050", stockCount: 120 }],
      rows: [{ limit: 50, quantity: 150, requested: 101, status: "adjusted" }],
    });
  });

  it("previews only stocked items for the stock-limited shop", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    rstest.stubEnv("AKROS_B2B_HOSTS", "");
    const response = await request({
      rows: [
        { code: "sku-a", quantity: 95, row: 2 },
        { code: "SKU-A", quantity: 10, row: 3 },
        { code: "SKU-B", quantity: 5, row: 4 },
        { code: "GROUP-P", quantity: 1, row: 5 },
        { code: "NOPE", quantity: 1, row: 6 },
      ],
    });
    expect(response.status).toBe(200);
    const body = parseCartImportResolution(await response.json());
    expect(body?.rows).toMatchObject([
      {
        code: "sku-a",
        limit: 10,
        quantity: 100,
        reason: "multiple",
        requested: 105,
        rows: [2, 3],
        status: "adjusted",
        unit: "ks",
      },
      {
        code: "SKU-B",
        quantity: 0,
        requested: 5,
        rows: [4],
        status: "out-of-stock",
        unit: "ks",
      },
      { code: "GROUP-P", quantity: 0, requested: 1, rows: [5], status: "unknown" },
      { code: "NOPE", quantity: 0, requested: 1, rows: [6], status: "unknown" },
    ]);
    // The corrected quantity reaches the 100-piece price tier, as it will in the cart.
    expect(body?.items).toMatchObject([
      {
        minimumQuantity: 10,
        priceExcludingVatMinor: 90,
        productId: "p",
        quantity: 100,
        quantityStep: 10,
        sku: "SKU-A",
        variantId: "a",
      },
    ]);
    // Five codes, one read of the memory that every search shares.
    expect(memoryReads).toBe(1);
  });

  it("reports adjustments and keeps the stock limit for the stock-limited shop", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    rstest.stubEnv("AKROS_B2B_HOSTS", "");
    const minimumResponse = await request({ rows: [{ code: "SKU-C", quantity: 5, row: 2 }] });
    const minimum = parseCartImportResolution(await minimumResponse.json());
    expect(minimum?.rows).toMatchObject([
      {
        code: "SKU-C",
        limit: 10,
        quantity: 10,
        reason: "minimum",
        requested: 5,
        rows: [2],
        status: "adjusted",
        unit: "ks",
      },
    ]);
    const stockResponse = await request({ rows: [{ code: "SKU-C", quantity: 50, row: 2 }] });
    const stock = parseCartImportResolution(await stockResponse.json());
    expect(stock?.rows[0]).toMatchObject({
      limit: 20,
      quantity: 20,
      reason: "stock",
      requested: 50,
      status: "adjusted",
    });
    const looseResponse = await request({ rows: [{ code: "SKU-D", quantity: 15, row: 2 }] });
    const loose = parseCartImportResolution(await looseResponse.json());
    expect(loose?.rows[0]).toMatchObject({
      limit: 10,
      quantity: 10,
      reason: "multiple",
      requested: 15,
      status: "adjusted",
    });
  });

  it("finds a code however its standard is typed, but never guesses between two SKUs", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    const response = await request({
      rows: ["din-933 sada", "DIN933 Sada", "iso7 x", "8591234567890"].map((code, index) => ({
        code,
        quantity: 1,
        row: index + 1,
      })),
    });
    const body = parseCartImportResolution(await response.json());
    expect(body?.rows).toMatchObject([
      { code: "din-933 sada", name: "Sada", status: "ok" },
      { code: "DIN933 Sada", name: "Sada", status: "ok" },
      { code: "iso7 x", status: "unknown" },
      // The code of an item is its SKU; a text that merely holds the number names nothing.
      { code: "8591234567890", status: "unknown" },
    ]);
  });

  it("says that the codes cannot be checked while the search is down, never that they are unknown", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    outage = true;
    const response = await request({ rows: [{ code: "SKU-A", quantity: 1, row: 1 }] });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ message: cs.server.cartImport.unavailable });
  });

  it("refuses foreign origins and malformed rows before reading the catalogue", async () => {
    const foreign = await request(
      { rows: [{ code: "A", quantity: 1, row: 1 }] },
      "https://evil.test",
    );
    const zero = await request({ rows: [{ code: "A", quantity: 0, row: 1 }] });
    const empty = await request({ rows: [] });
    expect([foreign.status, zero.status, empty.status]).toStrictEqual([403, 400, 400]);
    expect(memoryReads).toBe(0);
  });
});
