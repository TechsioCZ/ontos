import { Match, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { POST as completeMockPayment } from "@/app/api/ontos/payments/mock/complete/route";
import { verifyMockPaymentToken } from "@/ontos/mock-payment";
import { readOrderStatus } from "@/ontos/order-status";
import { testMarket } from "../support/market-fixture";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, relayedCalls, stubStorefrontClient } from "../support/owner-relay";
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
let network: Awaited<ReturnType<typeof serveHttp>>;
let held: StoredOrder;
/** While set, Merchandise cannot record a gateway outcome (a real outage). */
let outage: boolean;
/** Every request the storefront sent to the Shell. */
let requests: Request[];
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
        storefrontOrderStatus: Schema.optionalKey(
          Schema.Struct({ clientRequestId: Schema.String, orderId: Schema.String }),
        ),
      }),
    ),
  }),
);
/** The storefront order Action's commands this double answers, as Merchandise does. */
const OrderCommandSchema = Schema.Struct({
  command: Schema.Union([
    Schema.Struct({
      _tag: Schema.Literal("StartStorefrontPayment"),
      clientRequestId: Schema.optionalKey(Schema.String),
      customerAccountId: Schema.optionalKey(Schema.String),
      orderId: Schema.String,
    }),
    Schema.Struct({
      _tag: Schema.Literal("RecordStorefrontPayment"),
      orderId: Schema.String,
      outcome: Schema.Literals(["PAID", "FAILED", "CANCELLED", "PENDING"]),
      provider: Schema.optionalKey(Schema.String),
      providerRef: Schema.String,
    }),
  ]),
});
const decodeOrderCommand = Schema.decodeUnknownSync(OrderCommandSchema);
const refused = (code: string) => ({
  entityIds: [],
  storefrontOrder: { issues: [{ code, message: code }], lines: [], outcome: "REJECTED" },
});

/**
 * Merchandise's storefront order Action on the held order: a new payment opens only for the order's own shopper while
 * it is unpaid, by card and not cancelled; a gateway outcome is recorded on it.
 */
type OrderCommand = (typeof OrderCommandSchema.Type)["command"];
const recordPayment = (command: Extract<OrderCommand, { _tag: "RecordStorefrontPayment" }>) => {
  if (outage) {
    return Response.json({ code: "unavailable" }, { status: 503 });
  }
  if (command.orderId !== held.id || held.payment === undefined) {
    return Response.json(refused("NOT_FOUND"));
  }
  if (held.status === "CANCELLED") {
    return Response.json(refused("ORDER_NOT_PAYABLE"));
  }
  if (held.payment.status === "PAID") {
    return Response.json(refused("ORDER_ALREADY_PAID"));
  }
  held = { ...held, payment: { ...held.payment, status: command.outcome } };
  return Response.json({
    entityIds: [held.id],
    storefrontOrder: {
      issues: [],
      lines: [],
      orderId: held.id,
      orderNumber: held.number,
      outcome: "PAYMENT_RECORDED",
      paymentStatus: command.outcome,
    },
  });
};
const startPayment = (command: Extract<OrderCommand, { _tag: "StartStorefrontPayment" }>) => {
  const proven =
    command.orderId === held.id &&
    ((command.clientRequestId !== undefined && command.clientRequestId === held.clientRequestId) ||
      (command.customerAccountId !== undefined &&
        command.customerAccountId === held.customerAccountId));
  if (!proven) {
    return Response.json(refused("NOT_FOUND"));
  }
  if (held.payment?.method !== "ONLINE_GATEWAY" || held.status === "CANCELLED") {
    return Response.json(refused("ORDER_NOT_PAYABLE"));
  }
  if (held.payment.status === "PAID") {
    return Response.json(refused("ORDER_ALREADY_PAID"));
  }
  return Response.json({
    entityIds: [],
    storefrontOrder: {
      issues: [],
      lines: [],
      market: { configured: true, ...held.market },
      orderId: held.id,
      orderNumber: held.number,
      outcome: "PAYMENT_STARTED",
      payment: held.payment,
      paymentStatus: held.payment.status,
      status: held.status,
      totalMinor: held.totalMinor,
      totalVatMinor: held.totalVatMinor,
    },
  });
};
const orderAction = (command: OrderCommand) =>
  Match.value(command).pipe(
    Match.tag("RecordStorefrontPayment", recordPayment),
    Match.tag("StartStorefrontPayment", startPayment),
    Match.exhaustive,
  );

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
  rstest.resetModules();
  requests = [];
  outage = false;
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
      if (owner.path === "/merchandise/actions/place-storefront-order") {
        return orderAction(decodeOrderCommand(owner.query).command);
      }
      const { view = {} } = decodeRead(owner.query ?? {});
      if (view.orderClientRequestId !== undefined) {
        // Never reached: Merchandise refuses this storefront's key a guest receipt (the relay double states it).
        throw new Error("A guest receipt must not reach Merchandise from the AKROS storefront");
      }
      if (view.storefrontOrderStatus !== undefined) {
        const known =
          view.storefrontOrderStatus.orderId === held.id &&
          view.storefrontOrderStatus.clientRequestId === held.clientRequestId;
        return Response.json({
          orderStatus: known
            ? {
                id: held.id,
                number: held.number,
                payment: { label: "Platba kartou (demo)", ...held.payment },
                status: held.status,
                updatedAt: held.updatedAt,
              }
            : null,
          products: [],
        });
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
    requests.push(request.clone());
    return await shell(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  rstest.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "true");
});

afterEach(async () => {
  try {
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

/** The gateway's form: the shopper presses pay, cancel or "payment failed" in the session the start opened. */
const pressAtGateway = async (url: string, outcome: "PAID" | "FAILED" | "CANCELLED") => {
  const token = new URL(url, network.origin).searchParams.get("token") ?? "";
  const form = new FormData();
  form.set("token", token);
  form.set("outcome", outcome);
  const response = await completeMockPayment(
    new Request(`${network.origin}/api/ontos/payments/mock/complete`, {
      body: form,
      method: "POST",
    }),
  );
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(
    `/cs/potvrzeni-objednavky?order=${encodeURIComponent(orderId)}`,
  );
};
const redirectOf = async (response: Response) => {
  expect(response.status).toBe(200);
  return decodeStarted(await response.json()).paymentRedirectUrl;
};
/** What the confirmation page shows of the order's payment, read by the order's proof as the shop reads it. */
const shownPayment = async () => {
  const status = await readOrderStatus({ clientRequestId, orderId });
  return status?.payment?.status;
};

/** The gateway's form answer for the session the shopper holds, as the browser receives it. */
const submitAtGateway = async (url: string, outcome: "PAID" | "FAILED" | "CANCELLED") => {
  const token = new URL(url, network.origin).searchParams.get("token") ?? "";
  const form = new FormData();
  form.set("token", token);
  form.set("outcome", outcome);
  return await completeMockPayment(
    new Request(`${network.origin}/api/ontos/payments/mock/complete`, {
      body: form,
      method: "POST",
    }),
  );
};
/** The gateway page the answer sends the shopper to: its refusal and the session it still shows. */
const refusedPage = (response: Response) => {
  expect(response.status).toBe(303);
  const location = new URL(response.headers.get("location") ?? "", network.origin);
  expect(location.pathname).toBe("/cs/platba/mock");
  const session = verifyMockPaymentToken(location.searchParams.get("token") ?? "");
  expect(session).toMatchObject({ locale: "cs", orderId });
  return location.searchParams.get("refused");
};

describe("completing the demo gateway when OntOS records no outcome", () => {
  it("an order OntOS holds as paid answers the gateway page 'paid' and records nothing again", async () => {
    const session = await redirectOf(await ask({ clientRequestId, orderId }));
    await pressAtGateway(session, "PAID");
    const second = await submitAtGateway(session, "PAID");
    expect(refusedPage(second)).toBe("paid");
    expect(held.payment?.status).toBe("PAID");
  });

  it("a cancelled order answers the gateway page 'not-payable'", async () => {
    const session = await redirectOf(await ask({ clientRequestId, orderId }));
    held = { ...held, status: "CANCELLED" };
    expect(refusedPage(await submitAtGateway(session, "PAID"))).toBe("not-payable");
    expect(held.payment?.status).toBe("PENDING");
  });

  it("an order the storefront does not hold answers the gateway page 'not-found'", async () => {
    const session = await redirectOf(await ask({ clientRequestId, orderId }));
    held = { ...held, id: "0f0e0d0c-0b0a-4909-8807-060504030201" };
    expect(refusedPage(await submitAtGateway(session, "PAID"))).toBe("not-found");
  });

  it("a real outage answers 503 with a retryable message and no gateway page", async () => {
    const session = await redirectOf(await ask({ clientRequestId, orderId }));
    outage = true;
    const response = await submitAtGateway(session, "PAID");
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toBe(
      "Výsledek platby se nepodařilo předat obchodu. Zkuste to prosím znovu.",
    );
    expect(held.payment?.status).toBe("PENDING");
  });
});

describe("opening the demo gateway again for a placed order", () => {
  it.each([
    ["CANCELLED", "start -> cancel -> retry -> pay"],
    ["FAILED", "start -> payment failed -> retry -> pay"],
  ] as const)(
    "a guest pays after the gateway answered %s (%s), through the storefront's own access",
    async (firstOutcome, _path) => {
      const first = await redirectOf(await ask({ clientRequestId, orderId }));
      await pressAtGateway(first, firstOutcome);
      expect(await shownPayment()).toBe(firstOutcome);
      const retry = await redirectOf(await ask({ clientRequestId, orderId }));
      expect(retry).not.toBe(first);
      await pressAtGateway(retry, "PAID");
      expect(await shownPayment()).toBe("PAID");
      // A paid order opens no payment again, and says why.
      const again = await ask({ clientRequestId, orderId });
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({
        message: "Objednávka je už zaplacená. Další platba není potřeba.",
      });
      // Every start went through Merchandise's storefront order Action; no guest receipt was ever read.
      const calls = await relayedCalls(requests);
      expect(
        calls.filter((call) => call.path === "/merchandise/actions/place-storefront-order"),
      ).toHaveLength(5);
      expect(JSON.stringify(calls.map((call) => call.body))).not.toContain("orderClientRequestId");
    },
  );

  it("a signed-in customer pays their own order again after a cancelled attempt", async () => {
    held = storedOrder({ method: "ONLINE_GATEWAY", status: "CANCELLED" });
    const retry = await redirectOf(await ask({ orderId }, portalSession));
    expect(await sessionOf(Response.json({ paymentRedirectUrl: retry }))).toMatchObject({
      orderId,
      totalMinor: 12_062,
    });
    await pressAtGateway(retry, "PAID");
    expect(held.payment?.status).toBe("PAID");
    const again = await ask({ orderId }, portalSession);
    expect(again.status).toBe(409);
  });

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
    rstest.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "");
    held = storedOrder({ method: "ONLINE_GATEWAY", status: "PENDING" });
    const response = await ask({ clientRequestId, orderId });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      message: "Platba kartou není v tomto obchodě dostupná.",
    });
  });

  it("answers a paid order 409 with its own message, for a guest and a customer alike", async () => {
    held = storedOrder({ method: "ONLINE_GATEWAY", status: "PAID" });
    const responses = [
      await ask({ clientRequestId, orderId }),
      await ask({ orderId }, portalSession),
    ];
    expect(responses.map((response) => response.status)).toEqual([409, 409]);
    expect(await Promise.all(responses.map(async (response) => await response.json()))).toEqual([
      { message: "Objednávka je už zaplacená. Další platba není potřeba." },
      { message: "Objednávka je už zaplacená. Další platba není potřeba." },
    ]);
  });

  it.each([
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
    expect(await guest.json()).toEqual({
      message: "Tuto objednávku už nelze zaplatit online: je stornovaná nebo se neplatí kartou.",
    });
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
    rstest.useFakeTimers({ now: Date.now() + 30 * 60 * 1000 + 1, toFake: ["Date"] });
    try {
      expect(verifyMockPaymentToken(token)).toBeNull();
    } finally {
      rstest.useRealTimers();
    }
  });

  it("refuses another shopper's order and an order the shopper cannot prove", async () => {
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
    held = { ...held, customerAccountId: "portal-customer-2" };
    const anotherCustomers = await ask({ orderId }, portalSession);
    expect(anotherCustomers.status).toBe(404);
    const anonymous = await ask({ orderId });
    expect(anonymous.status).toBe(404);
    const malformed = await ask({ clientRequestId: "guessed", orderId });
    expect(malformed.status).toBe(400);
  });

  it("a deployed storefront's key cannot read a guest receipt at all", async () => {
    const { storefrontRead } = await import("@/ontos/gateway");
    await expect(
      storefrontRead("/currency-aware/merchandise/records", {
        view: {
          includeCategories: false,
          limit: 0,
          orderClientRequestId: clientRequestId,
          ordersLimit: 1,
          storefront: true,
        },
      }),
    ).rejects.toMatchObject({ code: "STOREFRONT_NOT_PERMITTED", status: 403 });
  });
});
