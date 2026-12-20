import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { POST } from "@/app/api/ontos/account/reorder/route";
import { addCartItems, createEmptyCart } from "@/features/cart/cart-state";
import { parseReorderResolution, prepareReorder } from "@/features/account/reorder";
import { cs } from "@/i18n/cs";
import { projectProducts as project } from "@/ontos/catalog-projection";
import type { CatalogProductVariant } from "@/ontos/catalog-types";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import type { CustomerOrder } from "@/ontos/order-model";
import { resolveReorder } from "@/ontos/reorder";

import { serveHttp } from "../support/http";
import { ownerDouble, relayedCalls, stubStorefrontClient } from "../support/owner-relay";
import { routeCalls, storefrontApiDouble } from "../support/storefront-api";
import { nextRequest } from "../support/next-request";

const baseVariantRecord = (id: string) => ({
  active: true,
  availability: "IN_STOCK",
  grossPriceMinor: 121,
  id,
  minimumQuantity: 10,
  name: `M 6 × ${id}`,
  priceMinor: 100,
  priceTiers: [
    { minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 },
    { minimumQuantity: 100, priceExcludingVatMinor: 95, priceMinor: 115 },
  ],
  sku: `SKU-${id}`,
  stockOnHand: 1000,
});
const variantRecord = (
  id: string,
  overrides: Partial<ReturnType<typeof baseVariantRecord>> &
    Pick<CatalogProductVariant, "orderQuantityMode" | "packageQuantity"> = {},
) => ({ ...baseVariantRecord(id), ...overrides });
const catalogRecords = (...variants: ReturnType<typeof variantRecord>[]) => ({
  products: [
    {
      active: true,
      availability: "IN_STOCK",
      id: "p",
      name: "Šrouby",
      slug: "srouby",
      variantRecords: variants,
      variantSummary: { count: 3, minGrossPriceMinor: 121, stockOnHand: 3000, units: ["ks"] },
      vatRate: 21,
    },
  ],
  revision: 1,
});
const catalog = (...variants: ReturnType<typeof variantRecord>[]) =>
  project(catalogRecords(...variants));
const orderLine = (variantId: string, quantity: number): CustomerOrder["lines"][number] => ({
  productId: "p",
  productName: "Šrouby",
  quantity,
  sku: `SKU-${variantId}`,
  // Saved receipt price: never reused for the new cart.
  unitPriceMinor: 99,
  variantId,
  variantName: `M 6 × ${variantId}`,
  vatRate: 21,
});

describe("repeat order resolution", () => {
  const sellingRules: {
    minimum: number;
    mode: NonNullable<CatalogProductVariant["orderQuantityMode"]>;
    quantities: number[];
    step: number;
  }[] = [
    { minimum: 10, mode: "MINIMUM_MULTIPLE", quantities: [20], step: 10 },
    { minimum: 200, mode: "LEGACY_PACKAGES", quantities: [], step: 200 },
  ];
  it.each(sellingRules)(
    "preserves the current $mode selling rule when repeating a piece order",
    ({ minimum, mode, quantities, step }: (typeof sellingRules)[number]) => {
      const resolution = resolveReorder(
        { lines: [orderLine("a", 20)] },
        catalog(
          variantRecord("a", {
            minimumQuantity: 10,
            orderQuantityMode: mode,
            packageQuantity: 200,
          }),
        ),
      );
      expect(resolution.items[0]).toMatchObject({ minimumQuantity: minimum, quantityStep: step });
      const prepared = addCartItems(createEmptyCart(), resolution.items);
      expect(prepared.cart.lines.map((line) => line.quantity)).toEqual(quantities);
    },
  );

  it("resolves the exact ordered variants at current OntOS prices and tiers", () => {
    const { items, skipped } = resolveReorder(
      { lines: [orderLine("a", 20), orderLine("b", 200)] },
      catalog(variantRecord("a"), variantRecord("b")),
    );
    expect(skipped).toEqual([]);
    expect(items.map((item) => [item.variantId, item.quantity, item.priceMinor])).toEqual([
      ["a", 20, 121],
      ["b", 200, 115],
    ]);
    expect(items[0]).toMatchObject({
      minimumQuantity: 10,
      name: "Šrouby",
      priceExcludingVatMinor: 100,
      productId: "p",
      sku: "SKU-a",
      slug: "srouby",
      stockCount: 1000,
      unit: "ks",
    });
  });

  it("skips variants no longer offered, without a price or with unknown availability", () => {
    const { items, skipped } = resolveReorder(
      { lines: [orderLine("gone", 10), orderLine("free", 10), orderLine("unknown", 10)] },
      catalog(
        variantRecord("free", { grossPriceMinor: 0, priceMinor: 0, priceTiers: [] }),
        variantRecord("unknown", { availability: "UNKNOWN" }),
      ),
    );
    expect(items).toEqual([]);
    expect(skipped).toEqual([
      { reason: "not-offered", sku: "SKU-gone" },
      { reason: "price-unavailable", sku: "SKU-free" },
      { reason: "availability-unknown", sku: "SKU-unknown" },
    ]);
  });

  it("repeats ordinary items but asks to configure cut items again", () => {
    const cutLine = {
      ...orderLine("a", 2),
      cut: {
        bars: 1,
        cutCount: 2,
        cutLengthMm: 1000,
        cuttingGrossMinor: 3630,
        cuttingVatMinor: 630,
        kerfMm: 0,
        pieceCount: 2,
        productionLengthMm: 6000,
      },
    };
    const resolution = resolveReorder(
      { lines: [cutLine, orderLine("b", 20)] },
      catalog(variantRecord("a"), variantRecord("b")),
    );
    expect(resolution.items.map((item) => item.variantId)).toEqual(["b"]);
    expect(parseReorderResolution(resolution)).toEqual(resolution);
    expect(resolution.skipped).toEqual([{ reason: "configure-cut", sku: "SKU-a" }]);
    const prepared = prepareReorder(createEmptyCart(), resolution, cs);
    expect(prepared.result.addedLines).toBe(1);
    expect(prepared.result.notices).toHaveLength(1);
  });

  it("skips missing lines and caps the repeated quantity at available stock", () => {
    const resolution = resolveReorder(
      { lines: [orderLine("a", 2000), orderLine("gone", 10)] },
      catalog(variantRecord("a")),
    );
    const prepared = prepareReorder(createEmptyCart(), resolution, cs);
    expect(prepared.result.addedLines).toBe(1);
    expect(resolution.skipped).toEqual([{ reason: "not-offered", sku: "SKU-gone" }]);
    expect(prepared.result.notices).toHaveLength(2);
    const applied = addCartItems(createEmptyCart(), prepared.items);
    expect(applied.cart.lines.map(({ quantity, variantId }) => [variantId, quantity])).toEqual([
      ["a", 1000],
    ]);
    expect(applied.notices).toEqual([
      { added: 1000, kind: "limited", requested: 2000, sku: "SKU-a", unit: "ks" },
    ]);
  });

  it("accepts only well-formed route bodies", () => {
    expect(parseReorderResolution({ items: [], skipped: [] })).toEqual({ items: [], skipped: [] });
    expect(parseReorderResolution({ items: [{ productId: "p" }], skipped: [] })).toBeNull();
    expect(parseReorderResolution({ items: [], skipped: [{ reason: "x", sku: "x" }] })).toBeNull();
    expect(parseReorderResolution(null)).toBeNull();
  });
});

const decodeGatewayRead = Schema.decodeUnknownSync(
  Schema.Struct({
    audience: Schema.String,
    query: Schema.optionalKey(
      Schema.Struct({
        view: Schema.optionalKey(
          Schema.Struct({
            storefront: Schema.optionalKey(Schema.Boolean),
            storefrontCatalog: Schema.optionalKey(
              Schema.Union([
                Schema.Struct({
                  includeCategories: Schema.Literal(false),
                  marketId: Schema.Literal(catalogMarket.marketId),
                  mode: Schema.Literal("categories"),
                }),
                Schema.Struct({
                  fields: Schema.String,
                  includeCategories: Schema.Boolean,
                  marketId: Schema.String,
                  pageSize: Schema.Number,
                  productIds: Schema.Array(Schema.String),
                  storefrontAppId: Schema.String,
                  variantIds: Schema.Array(Schema.String),
                }),
              ]),
            ),
            storefrontCustomerOrders: Schema.optionalKey(
              Schema.Struct({
                customerAccountId: Schema.String,
                offset: Schema.Number,
                orderId: Schema.optionalKey(Schema.String),
              }),
            ),
          }),
        ),
      }),
    ),
    readName: Schema.optionalKey(Schema.String),
  }),
);

describe("POST /api/ontos/account/reorder", () => {
  const account = { email: "a@b.cz", id: "acc", name: "A", partyId: "party", tenantId: "t" };
  const order: CustomerOrder = {
    createdAt: "2026-11-19T10:00:00.000Z",
    customerAccountId: account.id,
    id: "o1",
    lines: [orderLine("a", 20)],
    number: "OBJ-1",
    status: "NEW",
    totalMinor: 1980,
    totalVatMinor: 344,
    updatedAt: "2026-11-19T10:00:00.000Z",
  };
  /** The customer's portal realm and merchandise, as the edge relays them. */
  const owners = storefrontApiDouble(
    (call) =>
      Response.json(
        call.cookie === "commerce-portal.session=admitted"
          ? { account, state: "authenticated" }
          : { state: "anonymous" },
      ),
    ownerDouble((owner) => {
      if (owner.readName !== undefined) {
        const payload = decodeGatewayRead({ audience: owner.owner, query: owner.query });
        if (payload.audience === "commerce-market-catalog") {
          return Response.json(activeMarketCatalog);
        }
        if (payload.audience === "merchandise") {
          const view = payload.query?.view;
          const selection = view?.storefrontCustomerOrders;
          if (selection !== undefined) {
            const found =
              selection.customerAccountId === account.id && selection.orderId === order.id;
            return Response.json({ orders: found ? [order] : [], totalOrders: found ? 1 : 0 });
          }
          if (view?.storefrontCatalog !== undefined) {
            return Response.json({ market: catalogMarket, ...catalogRecords(variantRecord("a")) });
          }
        }
      }
      return Response.json({ message: `Unexpected request: ${owner.path}` }, { status: 404 });
    }),
  );
  let network: Awaited<ReturnType<typeof serveHttp>>;
  const request = (
    body: { customerAccountId?: string; orderId?: string },
    origin?: string,
    cookie = "commerce-portal.session=admitted",
  ) =>
    fetch(`${network.origin}/api/ontos/account/reorder`, {
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        cookie,
        [MARKET_LOCALE_HEADER]: "cs",
        origin: origin ?? network.origin,
      },
      method: "POST",
    });

  beforeEach(async () => {
    network = await serveHttp(async (incoming) => {
      const path = new URL(incoming.url).pathname;
      if (path === "/api/ontos/account/reorder") {
        const requestContext = nextRequest(incoming.url, {
          body: await incoming.text(),
          headers: incoming.headers,
          method: incoming.method,
        });
        try {
          return await requestContext.run(() => POST(requestContext.request));
        } finally {
          await requestContext.close();
        }
      }
      return await owners(incoming);
    });
    rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
    stubStorefrontClient();
  });

  afterEach(async () => {
    try {
      await network.close();
    } finally {
      rstest.unstubAllEnvs();
    }
  });

  it("reads the order of the admitted session only and resolves it against the catalogue", async () => {
    const response = await request({ customerAccountId: "someone-else", orderId: "o1" });
    expect(response.status).toBe(200);
    const body = parseReorderResolution(await response.json());
    await network.idle();
    const calls = await relayedCalls(network.requests);
    const accountRequests = await routeCalls(
      network.requests,
      (call) => call.route === "GET /portal-account",
    );
    // The storefront reads the account it resolves the order for (the edge proves it again behind the orders route).
    expect(accountRequests.map(({ cookie }) => cookie)).toStrictEqual([
      "commerce-portal.session=admitted",
    ]);
    const reads = calls
      .filter((owner) => owner.readName !== undefined)
      .map((owner) => {
        const rawBody = { audience: owner.owner, query: owner.query, readName: owner.readName };
        return { rawBody, read: decodeGatewayRead(rawBody) };
      });
    const orderReads = reads
      .filter(({ read }) => read.query?.view?.storefrontCustomerOrders !== undefined)
      .map(({ rawBody }) => rawBody);
    expect(orderReads).toHaveLength(1);
    expect(orderReads[0]).toMatchObject({
      audience: "merchandise",
      query: {
        view: {
          storefront: true,
          storefrontCustomerOrders: {
            customerAccountId: account.id,
            offset: 0,
            orderId: "o1",
          },
        },
      },
      readName: "records",
    });
    expect(reads.map(({ rawBody }) => rawBody)).toContainEqual(
      expect.objectContaining({
        audience: "merchandise",
        query: {
          view: {
            storefront: true,
            storefrontCatalog: {
              fields: "full",
              includeCategories: false,
              marketId: catalogMarket.marketId,
              pageSize: 1,
              productIds: ["p"],
              storefrontAppId: "akros-storefront",
              variantIds: ["a"],
            },
          },
        },
      }),
    );
    expect(body?.items).toHaveLength(1);
    expect(body?.items[0]).toMatchObject({ priceMinor: 121, quantity: 20, variantId: "a" });
  });

  it("refuses guests, foreign origins and unknown orders", async () => {
    const guest = await request({ orderId: "o1" }, undefined, "commerce-portal.session=guest");
    expect(guest.status).toBe(401);
    const foreignOrigin = await request({ orderId: "o1" }, "https://evil.test");
    expect(foreignOrigin.status).toBe(403);
    const missingOrderId = await request({});
    expect(missingOrderId.status).toBe(400);
    const unknownOrder = await request({ orderId: "missing" });
    expect(unknownOrder.status).toBe(404);
  });
});
