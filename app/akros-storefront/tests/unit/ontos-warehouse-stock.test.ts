import { Schema } from "effect";
import type { readProducts as ReadProducts } from "@/ontos/catalog-server";
import type { CatalogProductVariant } from "@/ontos/catalog-types";
import type { renderOperation as RenderOperation } from "@/ontos/render-operation";
import type { pendingWarehouseStock as PendingWarehouseStock } from "@/ontos/warehouse-stock";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { browserAt, serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import type { nextRequest } from "../support/next-request";

const legalEntityId = "71000000-0000-4000-8000-000000000024";
const marketId = "0b3d6c1e-2f4a-4c5b-8d6e-7f8091a2b3c4";
const variantId = "22222222-2222-4222-8222-222222222222";
const storefrontAppId = "sroubshop-storefront";
const effectivePeriod = { startsAt: "2020-01-01T00:00:00.000Z" };

const inventoryRequestSchema = Schema.Struct({
  customerConfigurationId: Schema.String,
  variantRefs: Schema.Array(
    Schema.Struct({
      moduleId: Schema.String,
      resourceId: Schema.String,
      resourceType: Schema.String,
      tenantId: Schema.String,
    }),
  ),
});
let revision = 1;
let warehouseDisplay: string | null;
let network: Awaited<ReturnType<typeof serveHttp>>;
let requestContext: typeof nextRequest;
let readProducts: typeof ReadProducts;
let pendingWarehouseStock: typeof PendingWarehouseStock;
let renderOperation: typeof RenderOperation;
let inventoryReads: { body: typeof inventoryRequestSchema.Type; tenantId: string }[];
let answerInventory = true;
let inventoryGate: Promise<boolean> | null = null;

const product = () => ({
  active: true,
  availability: "IN_STOCK",
  catalogVariantId: variantId,
  categoryId: "srouby",
  currency: "CZK",
  currentPriceMinor: 100,
  grossPriceMinor: 121,
  id: "p1",
  imageAlt: "p1",
  imageSrc: "/akros/products/product-01.jpg",
  minimumQuantity: 1,
  name: "p1",
  sku: "P1",
  slug: "p1",
  stockOnHand: 5,
  stockTracked: true,
  unit: "ks",
  variantRecords: [
    {
      active: true,
      availability: "IN_STOCK",
      catalogVariantId: variantId,
      grossPriceMinor: 121,
      id: "v1",
      label: "A",
      minimumQuantity: 1,
      name: "A",
      priceMinor: 100,
      priceTiers: [{ minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 }],
      sku: "V1",
      stockOnHand: 5,
      unit: "ks",
    },
  ],
  variantSummary: { count: 1, minGrossPriceMinor: 121, stockOnHand: 5, units: ["ks"] },
});

const inRequest = async <T>(action: () => T): Promise<Awaited<T>> => {
  const context = requestContext("http://shop.test/", {
    headers: { host: "shop.test", "x-akros-market-locale": "cs" },
  });
  try {
    return await context.run(action);
  } finally {
    await context.close();
  }
};

beforeEach(async () => {
  revision = 1;
  warehouseDisplay = null;
  inventoryReads = [];
  answerInventory = true;
  inventoryGate = null;
  rstest.resetModules();
  network = await serveHttp(
    ownerDouble(async (owner) => {
      if (owner.owner === "commerce-market-catalog") {
        return Response.json({
          associations: [
            {
              channel: "B2C",
              effectivePeriod,
              marketRef: { resourceId: marketId },
              sellingLegalEntityRef: { resourceId: legalEntityId },
              storefrontRef: { appId: storefrontAppId, tenantId: "test-tenant" },
            },
            {
              channel: "B2B",
              effectivePeriod,
              marketRef: { resourceId: marketId },
              sellingLegalEntityRef: { resourceId: legalEntityId },
              storefrontRef: { appId: storefrontAppId, tenantId: "test-tenant" },
            },
          ],
          markets: [
            {
              effectivePeriod,
              lifecycle: "ACTIVE",
              marketCode: "AKROS-CS",
              marketRef: { resourceId: marketId },
              sellingLegalEntityRef: { resourceId: legalEntityId },
              supportedLocales: ["cs"],
            },
          ],
        });
      }
      if (owner.owner === "inventory") {
        const body = Schema.decodeUnknownSync(inventoryRequestSchema)(owner.query);
        inventoryReads.push({ body, tenantId: body.variantRefs[0]?.tenantId ?? "" });
        await inventoryGate;
        if (!answerInventory) {
          return Response.json({ code: "owner_unavailable" }, { status: 500 });
        }
        return Response.json({
          items: [
            {
              positions: [
                { locationName: "Sklad Praha", quantity: "837" },
                { locationName: "Sklad Brno", quantity: "19" },
              ],
              variantId,
            },
          ],
        });
      }
      const { view } = Schema.decodeUnknownSync(
        Schema.Struct({
          view: Schema.Struct({
            storefrontCatalog: Schema.Struct({
              featured: Schema.optional(Schema.Boolean),
              includeCategories: Schema.optional(Schema.Boolean),
              marketId: Schema.optional(Schema.String),
              mode: Schema.optional(Schema.String),
            }),
          }),
        }),
      )(owner.query);
      const query = view.storefrontCatalog;
      if (query.mode === "categories" && query.marketId !== undefined) {
        return Response.json({
          market: { configured: true, currency: "CZK", marketCode: "AKROS-CS", marketId },
          products: [],
          revision: 1,
        });
      }
      if (query.mode === "categories") {
        return Response.json({
          categories: [
            {
              hasChildren: false,
              id: "srouby",
              name: "Šrouby",
              parentId: null,
              position: 1,
              published: true,
              slug: "srouby",
            },
          ],
          revision,
        });
      }
      if (view.storefrontCatalog.featured === true) {
        return Response.json({
          homepageFeaturedProductIds: [],
          page: 1,
          pageSize: 20,
          products: [],
          revision: 1,
          total: 0,
        });
      }
      return Response.json({
        homepageFeaturedProductIds: [],
        page: 1,
        pageSize: 1,
        products: [product()],
        revision,
        total: 1,
        warehouseDisplay: warehouseDisplay ?? undefined,
      });
    }),
  );
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", storefrontAppId);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  rstest.stubEnv(
    "ONTOS_STOREFRONT_ERP_OFFERS",
    JSON.stringify({ [legalEntityId]: { customerConfigurationId: "customer-config-1" } }),
  );
  ({ nextRequest: requestContext } = await import("../support/next-request"));
  ({ readProducts } = await import("@/ontos/catalog-server"));
  ({ pendingWarehouseStock } = await import("@/ontos/warehouse-stock"));
  ({ renderOperation } = await import("@/ontos/render-operation"));
});

afterEach(async () => {
  try {
    await network.idle();
  } finally {
    rstest.useRealTimers();
    rstest.restoreAllMocks();
    rstest.unstubAllEnvs();
    await network.close();
  }
});

const visit = async () =>
  await inRequest(async () => {
    const page = await readProducts({ pageSize: 1, slug: "p1" }, "full");
    const [unit] = page.products[0].detail.variants;
    return await pendingWarehouseStock([unit], renderOperation(), page.warehouseDisplay)(unit)
      .pendingStockLocations?.locations;
  });
const saveAndVisit = async (choice: string) => {
  warehouseDisplay = choice;
  revision += 1;
  rstest.advanceTimersByTime(1550);
  return await visit();
};

describe("warehouse stock on a product detail read", () => {
  it("does not fetch or expose warehouse rows for AKROS B2C even when the owner offers a branch breakdown", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    warehouseDisplay = "quantity";
    expect(await visit()).toBeUndefined();
    expect(inventoryReads).toEqual([]);
    const page = await inRequest(() =>
      readProducts({ pageSize: 1, slug: "p1" }, "full", false, { warehouses: true }),
    );
    expect(page.warehouseDisplay).toBe("hidden");
    expect(page.products[0]?.detail.variants[0]?.stockLocations).toBeUndefined();
    expect(inventoryReads).toEqual([]);
  });

  it("gives AKROS B2B exact quantities per warehouse even when the shop setting withholds amounts", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    rstest.stubEnv("AKROS_B2B_APP_ID", storefrontAppId);
    rstest.stubEnv("AKROS_B2B_CLIENT_ID", "storefront-test-client");
    rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "storefront-test-secret");
    warehouseDisplay = "availability";
    const { inChannel } = await import("@/ontos/channel");
    expect(await inChannel("B2B", () => visit())).toEqual([
      { name: "Sklad Praha", quantity: "837" },
      { name: "Sklad Brno", quantity: "19" },
    ]);
    const page = await inChannel("B2B", () =>
      inRequest(() =>
        readProducts({ pageSize: 1, slug: "p1" }, "full", false, { warehouses: true }),
      ),
    );
    expect(page.warehouseDisplay).toBe("quantity");
    expect(page.products[0]?.detail.variants[0]?.stockLocations).toEqual([
      { name: "Sklad Praha", quantity: "837" },
      { name: "Sklad Brno", quantity: "19" },
    ]);
  });
  it("never asks Inventory for a variant supplied only in the chooser URL", async () => {
    const { GET } = await import("@/app/api/ontos/product-variants/[slug]/route");
    const foreign = "33333333-3333-4333-8333-333333333333";
    const request = new Request(
      `http://shop.test/api/ontos/product-variants/p1?display=quantity&warehouseDisplay=quantity&variantIds=${foreign}&variantDetail=${foreign}`,
    );
    const response = await inRequest(() =>
      GET(request, { params: Promise.resolve({ slug: "p1" }) }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("837");
    expect(
      inventoryReads.flatMap(({ body }) => body.variantRefs.map((ref) => ref.resourceId)),
    ).toEqual([variantId]);
  });

  it("refreshes the same cached product and its streamed warehouses after each saved revision", async () => {
    rstest.useFakeTimers({ toFake: ["Date"] });
    expect(await visit()).toEqual([{ name: "Sklad Praha" }, { name: "Sklad Brno" }]);
    const quantity = await saveAndVisit("quantity");
    expect(quantity?.[0]).toEqual({ name: "Sklad Praha", quantity: "837" });
    const calls = inventoryReads.length;
    expect(await saveAndVisit("hidden")).toBeUndefined();
    expect(inventoryReads).toHaveLength(calls);
    const availability = await saveAndVisit("availability");
    expect(availability?.[0]).toEqual({ name: "Sklad Praha" });
  }, 15_000);

  it("attaches every warehouse of a linked Catalog Variant in Inventory order", async () => {
    const page = await inRequest(() =>
      readProducts({ pageSize: 1, slug: "p1" }, "full", false, { warehouses: true }),
    );
    expect(page.products[0]?.detail.variants[0]?.stockLocations).toEqual([
      { name: "Sklad Praha" },
      { name: "Sklad Brno" },
    ]);
    expect(inventoryReads).toHaveLength(1);
    expect(inventoryReads[0]?.body).toEqual({
      customerConfigurationId: "customer-config-1",
      variantRefs: [
        {
          moduleId: "commerce.catalog",
          resourceId: variantId,
          resourceType: "commerce.catalog.variant",
          tenantId: "00000000-0000-4000-8000-000000000001",
        },
      ],
    });
  });

  it("keeps the product readable when Inventory refuses the warehouse read", async () => {
    rstest.spyOn(console, "error").mockImplementation(() => {});
    answerInventory = false;
    const page = await inRequest(() =>
      readProducts({ pageSize: 1, slug: "p1" }, "full", false, { warehouses: true }),
    );
    expect(page.products[0]?.detail.variants[0]).toMatchObject({ id: "v1", stockCount: 5 });
    expect(page.products[0]?.detail.variants[0]?.stockLocations).toBeUndefined();
    expect(inventoryReads.length).toBeGreaterThan(0);
  });

  it("does not ask Inventory for a read that does not request warehouses", async () => {
    const page = await inRequest(() => readProducts({ pageSize: 1, slug: "p1" }, "full"));
    expect(page.products[0]?.detail.variants[0]?.stockLocations).toBeUndefined();
    expect(inventoryReads).toHaveLength(0);
  });

  it("offers a page every unit before Inventory answers, with its warehouses to follow", async () => {
    const gate = Promise.withResolvers<boolean>();
    inventoryGate = gate.promise;
    await inRequest(async () => {
      const page = await readProducts({ pageSize: 1, slug: "p1" }, "full");
      const [variant] = page.products[0].detail.variants;
      // Inventory has not answered yet: price, stock and availability cannot come from it.
      const { pendingStockLocations, ...offer } = pendingWarehouseStock(
        [variant],
        renderOperation(),
      )(variant);
      expect(offer).toEqual(variant);
      gate.resolve(true);
      expect(await pendingStockLocations?.locations).toEqual([
        { name: "Sklad Praha" },
        { name: "Sklad Brno" },
      ]);
    });
    expect(inventoryReads).toHaveLength(1);
  });

  it("ends a refused list empty and holds no place for the next one", async () => {
    rstest.spyOn(console, "error").mockImplementation(() => {});
    const unit: Pick<CatalogProductVariant, "catalogVariantId" | "pendingStockLocations"> = {
      catalogVariantId: variantId,
    };
    const read = async () =>
      await inRequest(async () => {
        const { pendingStockLocations } = pendingWarehouseStock([unit], renderOperation())(unit);
        return {
          lines: pendingStockLocations?.lines,
          locations: await pendingStockLocations?.locations,
        };
      });
    await read();
    answerInventory = false;
    // The place the last list needed is held; the refusal leaves no gap on the pages after it.
    expect(await read()).toEqual({ lines: 2, locations: [] });
    expect(await read()).toEqual({ lines: 0, locations: [] });
  });
});
