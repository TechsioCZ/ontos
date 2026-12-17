// @vitest-environment node
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyMockPaymentToken } from "@/ontos/mock-payment";
import { testMarket } from "../support/market-fixture";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { storefrontApiDouble } from "../support/storefront-api";

const clientRequestId = "sf-12345678-1234-4234-8234-123456789abc";
const orderId = "5a1e8e88-70fc-4ddc-aeab-9faa0162b944";
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const portalSession = "commerce-portal.session_token=admitted";
const account = {
  email: "verified@example.test",
  id: "portal-customer-1",
  name: "Customer",
  partyId: "admitted-party-1",
  tenantId: "admitted-tenant",
};

/** The storefront order OntOS holds; its payment and status decide whether it can still be paid online. */
interface StoredOrder {
  channel: string;
  clientRequestId: string;
  createdAt: string;
  customerAccountId: string;
  id: string;
  lines: never[];
  market: { currency: string; marketCode: string; marketId: string };
  number: string;
  payment?: { label: string; method: string; priceMinor: number; status: string };
  status: string;
  totalMinor: number;
  totalVatMinor: number;
  updatedAt: string;
}
const storedOrder = (
  payment: { method: string; status: string } | null,
  status = "NEW",
): StoredOrder => {
  const order: StoredOrder = {
    channel: "STOREFRONT",
    clientRequestId,
    createdAt: "2026-12-17T10:00:00.000Z",
    customerAccountId: account.id,
    id: orderId,
    lines: [],
    market: { currency: "CZK", marketCode: "AKROS-CZ", marketId: testMarket.marketId },
    number: "OBJ-2026-0056",
    status,
    totalMinor: 12_062,
    totalVatMinor: 2093,
    updatedAt: "2026-12-17T10:00:00.000Z",
  };
  if (payment !== null) {
    order.payment = { label: "Platba kartou (demo)", priceMinor: 0, ...payment };
  }
  return order;
};
const decodeStarted = Schema.decodeUnknownSync(
  Schema.Struct({ paymentRedirectUrl: Schema.String }),
);
interface CatalogRecords {
  checkout: {
    carrierTrackingAvailable: boolean;
    paymentAvailable: boolean;
    shippingMethods: never[];
  };
  market?: { configured: boolean; currency: string; marketCode: string; marketId: string };
  products: never[];
  revision: number;
  totalProducts: number;
}
/** The parts of a merchandise read this double answers by. */
const decodeRead = Schema.decodeUnknownSync(
  Schema.Struct({
    view: Schema.optionalKey(
      Schema.Struct({
        orderClientRequestId: Schema.optionalKey(Schema.String),
        storefrontCatalog: Schema.optionalKey(
          Schema.Struct({ marketId: Schema.optionalKey(Schema.String) }),
        ),
        storefrontCustomerOrders: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  }),
);

let network: Awaited<ReturnType<typeof serveHttp>>;
let held: StoredOrder;

const ask = async (body: Schema.JsonObject, cookie?: string) => {
  const headers = new Headers({
    "content-type": "application/json",
    origin: network.origin,
    "x-akros-market-locale": "cs",
  });
  if (cookie !== undefined) {
    headers.set("cookie", cookie);
  }
  const response = await fetch(`${network.origin}/api/ontos/payments/mock/start`, {
    body: JSON.stringify(body),
    headers,
    method: "POST",
  });
  await network.idle();
  return response;
};

/** The gateway session a 200 answer opens, as the gateway page and the outcome route verify it. */
const sessionOf = async (response: Response) => {
  const url = decodeStarted(await response.json()).paymentRedirectUrl;
  expect(url).toMatch(/^\/cs\/platba\/mock\?token=/u);
  return verifyMockPaymentToken(new URL(url, network.origin).searchParams.get("token") ?? "");
};

beforeEach(async () => {
  vi.resetModules();
  held = storedOrder({ method: "ONLINE_GATEWAY", status: "PENDING" });
  const { POST } = await import("@/app/api/ontos/payments/mock/start/route");
  const shell = storefrontApiDouble(
    (call) =>
      call.route === "GET /portal-account"
        ? Response.json(
            call.cookie === portalSession
              ? { account, state: "authenticated" }
              : { state: "anonymous" },
          )
        : new Response(null, { status: 404 }),
    ownerDouble((owner) => {
      if (owner.owner === "commerce-market-catalog") {
        const effectivePeriod = { startsAt: "2020-01-01T00:00:00.000Z" };
        const sellingLegalEntityRef = { resourceId: legalEntityId };
        const marketRef = { resourceId: testMarket.marketId };
        return Response.json({
          associations: [
            {
              channel: "B2C",
              effectivePeriod,
              marketRef,
              sellingLegalEntityRef,
              storefrontRef: { appId: "akros-storefront", tenantId: account.tenantId },
            },
          ],
          markets: [
            {
              effectivePeriod,
              lifecycle: "ACTIVE",
              marketCode: "AKROS-CZ",
              marketRef,
              sellingLegalEntityRef,
              supportedLocales: ["cs"],
            },
          ],
        });
      }
      const { view = {} } = decodeRead(owner.query ?? {});
      if (view.orderClientRequestId !== undefined) {
        const orders = view.orderClientRequestId === held.clientRequestId ? [held] : [];
        return Response.json({ orders, products: [], revision: 7 });
      }
      if (view.storefrontCustomerOrders !== undefined) {
        return Response.json({ orders: [held], totalOrders: 1 });
      }
      const marketId = view.storefrontCatalog?.marketId;
      const records: CatalogRecords = {
        checkout: { carrierTrackingAvailable: false, paymentAvailable: true, shippingMethods: [] },
        products: [],
        revision: 7,
        totalProducts: 0,
      };
      if (marketId !== undefined) {
        records.market = { configured: true, currency: "CZK", marketCode: "AKROS-CZ", marketId };
      }
      return Response.json(records);
    }),
  );
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname === "/api/ontos/payments/mock/start") {
      const context = nextRequest(request.url, {
        body: await request.text(),
        headers: request.headers,
        method: "POST",
      });
      try {
        return await context.run(() => POST(context.request));
      } finally {
        await context.close();
      }
    }
    return await shell(request);
  });
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  vi.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  vi.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "true");
});

afterEach(async () => {
  try {
    await network.close();
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("opening the demo gateway again for a placed order", () => {
  it.each(["PENDING", "UNPAID", "FAILED", "CANCELLED"])(
    "signs a fresh session for a guest's unpaid card order (payment %s)",
    async (paymentStatus) => {
      held = storedOrder({ method: "ONLINE_GATEWAY", status: paymentStatus });
      const response = await ask({ clientRequestId, orderId });
      expect(response.status).toBe(200);
      expect(await sessionOf(response)).toMatchObject({
        currency: "CZK",
        locale: "cs",
        orderId,
        orderNumber: "OBJ-2026-0056",
        totalMinor: 12_062,
      });
    },
  );

  it("opens nothing where the demo gateway is switched off, not even for an unpaid card order", async () => {
    vi.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "");
    held = storedOrder({ method: "ONLINE_GATEWAY", status: "PENDING" });
    const response = await ask({ clientRequestId, orderId });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      message: "Platba kartou není v tomto obchodě dostupná.",
    });
  });

  it("signs a fresh session for a signed-in customer's own unpaid card order", async () => {
    const response = await ask({ orderId }, portalSession);
    expect(response.status).toBe(200);
    expect(await sessionOf(response)).toMatchObject({ orderId, totalMinor: 12_062 });
  });

  it.each([
    ["a paid order", storedOrder({ method: "ONLINE_GATEWAY", status: "PAID" })],
    [
      "a cancelled order",
      storedOrder({ method: "ONLINE_GATEWAY", status: "PENDING" }, "CANCELLED"),
    ],
    [
      "a cancelled order whose card payment was cancelled",
      storedOrder({ method: "ONLINE_GATEWAY", status: "CANCELLED" }, "CANCELLED"),
    ],
    ["a cash on delivery order", storedOrder({ method: "CASH_ON_DELIVERY", status: "UNPAID" })],
    ["an order without a payment", storedOrder(null)],
  ])("issues no session for %s", async (_name, order) => {
    held = order;
    const guest = await ask({ clientRequestId, orderId });
    expect(guest.status).toBe(409);
    expect(await guest.json()).not.toHaveProperty("paymentRedirectUrl");
    const customer = await ask({ orderId }, portalSession);
    expect(customer.status).toBe(409);
  });

  it("refuses the re-issued session once it is tampered with or expired", async () => {
    const response = await ask({ clientRequestId, orderId });
    const body = decodeStarted(await response.json());
    const token = new URL(body.paymentRedirectUrl, network.origin).searchParams.get("token") ?? "";
    expect(verifyMockPaymentToken(token)).not.toBeNull();
    const [payload = "", signature = ""] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...verifyMockPaymentToken(token), totalMinor: 1 }),
    ).toString("base64url");
    expect(verifyMockPaymentToken(`${forged}.${signature}`)).toBeNull();
    expect(verifyMockPaymentToken(`${payload}.${signature.slice(0, -2)}xx`)).toBeNull();
    vi.useFakeTimers({ now: Date.now() + 30 * 60 * 1000 + 1, toFake: ["Date"] });
    try {
      expect(verifyMockPaymentToken(token)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an order the shopper cannot prove", async () => {
    const otherSubmission = await ask({
      clientRequestId: "sf-87654321-1234-4234-8234-123456789abc",
      orderId,
    });
    expect(otherSubmission.status).toBe(404);
    const otherOrder = await ask({
      clientRequestId,
      orderId: "0f0e0d0c-0b0a-4909-8807-060504030201",
    });
    expect(otherOrder.status).toBe(404);
    const anonymous = await ask({ orderId });
    expect(anonymous.status).toBe(404);
    const malformed = await ask({ clientRequestId: "guessed", orderId });
    expect(malformed.status).toBe(400);
  });
});
