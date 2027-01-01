import { ChangeStorefrontPaymentCommandSchema } from "@app/merchandise-storefront-contracts/storefront-order";
import { Match, Option, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { cancelComgatePayment, createComgatePayment, readComgateStatus } from "@/ontos/comgate";
import { testMarket } from "../support/market-fixture";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { storefrontApiDouble } from "../support/storefront-api";

const clientRequestId = "sf-12345678-1234-4234-8234-123456789abc";
const orderId = "5a1e8e88-70fc-4ddc-aeab-9faa0162b944";
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const account = {
  email: "shopper@example.test",
  id: "portal-customer-1",
  name: "Test Shopper",
  partyId: "admitted-party-1",
  tenantId: "admitted-tenant",
};
const merchant = "123456";
const secret = "shop-secret-value";
const credentials = `${merchant}:${secret}`;
const basicAuth = `Basic ${Buffer.from(credentials).toString("base64")}`;

type Outcome = "CANCELLED" | "FAILED" | "PAID" | "PENDING";
type Provider = "COMGATE" | "MOCK_HOSTED";

interface HeldOrder {
  clientRequestId: string;
  contact: { email: string; name: string };
  customerAccountId: string;
  history: string[];
  id: string;
  market: { currency: "CZK" | "EUR" | "USD"; marketCode: string; marketId: string };
  number: string;
  payment: {
    label: string;
    method: "ONLINE_GATEWAY" | "CASH_ON_DELIVERY";
    priceMinor: number;
    provider?: Provider;
    providerRef?: string;
    status: "CANCELLED" | "FAILED" | "PAID" | "PENDING" | "UNPAID";
  };
  status: string;
  totalMinor: number;
  totalVatMinor: number;
  updatedAt: string;
}
interface RecordCommand {
  _tag: "RecordStorefrontPayment";
  orderId: string;
  outcome: Outcome;
  provider: Provider;
  providerRef: string;
}
interface StartBody {
  clientRequestId?: string;
  orderId: string;
}
interface ComgateCreatePayload {
  country: string;
  curr: string;
  email: string;
  fullName: string;
  label: string;
  method: string;
  price: number;
  refId: string;
  test: boolean;
  url_cancelled: string;
  url_paid: string;
  url_pending: string;
}
interface ComgateStatusBody {
  code: number;
  curr: string;
  merchant: string;
  message: string;
  price: string;
  refId: string;
  status: string;
  test: string;
  transId: string;
}
interface ComgatePushPayload {
  curr: string;
  merchant: string;
  price: string;
  refId: string;
  secret: string;
  status: string;
  test: string;
  transId: string;
}

const CreatePayloadSchema = Schema.Struct({
  country: Schema.String,
  curr: Schema.String,
  email: Schema.String,
  fullName: Schema.String,
  label: Schema.String,
  method: Schema.String,
  price: Schema.Number,
  refId: Schema.String,
  test: Schema.Boolean,
  url_cancelled: Schema.String,
  url_paid: Schema.String,
  url_pending: Schema.String,
});
const decodeCreatePayload = Schema.decodeUnknownSync(Schema.fromJsonString(CreatePayloadSchema));

let held: HeldOrder;
let marketLifecycle: "ACTIVE" | "SUSPENDED";
let network: Awaited<ReturnType<typeof serveHttp>>;
let startRoute: (
  request: Request,
  createPayment?: typeof createComgatePayment,
  readStatus?: typeof readComgateStatus,
  cancelPayment?: typeof cancelComgatePayment,
) => Promise<Response>;
let comgateCancels: string[];
let statusRoute: (request: Request, readStatus?: typeof readComgateStatus) => Promise<Response>;
let changeRoute: (request: Request) => Promise<Response>;
const confirmation = {
  expectedPaymentPriceMinor: 4000,
  expectedTotalMinor: 117_000,
  paymentMethod: "CASH_ON_DELIVERY",
} as const;
let paymentChanges: (typeof ChangeStorefrontPaymentCommandSchema.Type)[];
let notifyRoute: (request: Request, readStatus?: typeof readComgateStatus) => Promise<Response>;
let paymentWrites: number;
let recordCommands: RecordCommand[];
let ownerReceipt: Response | null;
let attempts: Map<string, ReturnType<typeof paymentOrder>>;
let comgateCreateRequests: { authorization: string | null; payload: ComgateCreatePayload }[];
let comgateStatusRequests: { authorization: string | null; transId: string }[];
let comgateStatuses: Map<string, ComgateStatusBody>;
let nextTransId: number;
let createRefusal: string | null;

const refused = (code: string) => ({
  entityIds: [],
  storefrontOrder: { issues: [{ code, message: code }], lines: [], outcome: "REJECTED" },
});

const orderPaymentAnswer = (payment: HeldOrder["payment"]) => ({
  issues: [],
  lines: [],
  orderId: held.id,
  orderNumber: held.number,
  outcome: "PAYMENT_RECORDED",
  payment,
  paymentMinor: payment.priceMinor,
  paymentStatus: payment.status,
  status: held.status,
  totalMinor: held.totalMinor,
  totalVatMinor: held.totalVatMinor,
});

const startPayment = (command: {
  clientRequestId?: string;
  customerAccountId?: string;
  orderId: string;
}) => {
  const proven =
    command.orderId === held.id &&
    ((command.clientRequestId !== undefined && command.clientRequestId === held.clientRequestId) ||
      (command.customerAccountId !== undefined &&
        command.customerAccountId === held.customerAccountId));
  if (!proven) {
    return Response.json(refused("NOT_FOUND"));
  }
  if (held.payment.method !== "ONLINE_GATEWAY" || held.status === "CANCELLED") {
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
      payer: held.contact,
      payment: held.payment,
      paymentStatus: held.payment.status,
      status: held.status,
      totalMinor: held.totalMinor,
      totalVatMinor: held.totalVatMinor,
    },
  });
};

const paymentOrder = () => ({
  currency: held.market.currency,
  id: held.id,
  number: held.number,
  payment: {
    provider: held.payment.provider,
    providerRef: held.payment.providerRef,
    status: held.payment.status,
  },
  totalMinor: held.totalMinor,
});

const recordPayment = (command: RecordCommand) => {
  recordCommands.push(command);
  if (command.orderId !== held.id) {
    return Response.json(refused("NOT_FOUND"));
  }
  if (ownerReceipt !== null) {
    return ownerReceipt.clone();
  }
  if (held.status === "CANCELLED") {
    return Response.json(refused("ORDER_NOT_PAYABLE"));
  }
  if (
    held.payment.status === command.outcome &&
    held.payment.provider === command.provider &&
    held.payment.providerRef === command.providerRef
  ) {
    return Response.json({
      entityIds: [held.id],
      storefrontOrder: orderPaymentAnswer(held.payment),
    });
  }
  if (held.payment.status === "PAID") {
    return Response.json({ code: "ACTION_PERMISSION_DENIED", status: 403 }, { status: 403 });
  }
  const payment: HeldOrder["payment"] = {
    ...held.payment,
    provider: command.provider,
    providerRef: command.providerRef,
    status: command.outcome,
  };
  held = {
    ...held,
    history: [...held.history, `${held.payment.status}->${command.outcome}`],
    payment,
  };
  attempts.set(command.providerRef, paymentOrder());
  paymentWrites += 1;
  return Response.json({
    entityIds: [held.id],
    storefrontOrder: orderPaymentAnswer(payment),
  });
};

const OrderCommandSchema = Schema.Struct({
  command: Schema.Union([
    ChangeStorefrontPaymentCommandSchema,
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
      provider: Schema.Literals(["COMGATE", "MOCK_HOSTED"]),
      providerRef: Schema.String,
    }),
  ]),
});
const decodeCommand = Schema.decodeUnknownSync(OrderCommandSchema);
const OwnerReadSchema = Schema.Struct({
  view: Schema.Struct({
    storefrontCatalog: Schema.optionalKey(
      Schema.Struct({ marketId: Schema.optionalKey(Schema.String) }),
    ),
    storefrontPaymentOrder: Schema.optionalKey(
      Schema.Struct({
        orderNumber: Schema.String,
        providerRef: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
});
const decodeOwnerRead = Schema.decodeUnknownOption(OwnerReadSchema);

const ask = async (path: string, init: RequestInit) => {
  const response = await fetch(`${network.origin}${path}`, init);
  await network.idle();
  return response;
};

const start = async (body: StartBody, step: "start" | "status" = "start") =>
  await ask(`/api/ontos/payments/comgate/${step}`, {
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      origin: network.origin,
      "x-akros-market-locale": "cs",
    },
    method: "POST",
  });

const statusOf = (
  transId: string,
  status: string,
  overrides: Partial<ComgateStatusBody> = {},
): ComgateStatusBody => ({
  code: 0,
  curr: held.market.currency,
  merchant,
  message: "OK",
  price: String(held.totalMinor),
  refId: held.number,
  status,
  test: "true",
  transId,
  ...overrides,
});

const push = (
  transId: string,
  status: string,
  overrides: Partial<ComgatePushPayload> = {},
): string =>
  JSON.stringify({
    curr: held.market.currency,
    merchant,
    price: String(held.totalMinor),
    refId: held.number,
    secret,
    status,
    test: "true",
    transId,
    ...overrides,
  });

const notify = async (body: string, contentType = "application/json") =>
  await ask("/api/ontos/payments/comgate/notify", {
    body,
    headers: { "content-type": contentType },
    method: "POST",
  });

// A method change belongs to Merchandise, not to the callback. Keep its active COD total
// separate from the transaction-specific snapshot returned by the payment-order read.
const switchedToCod = async (feeMinor: number) => {
  held.totalMinor = 113_000;
  const attempt = async (transId: string, result: "CANCELLED" | "FAILED") => {
    await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
    comgateStatuses.set(transId, statusOf(transId, result));
    await expect(notify(push(transId, result))).resolves.toMatchObject({ status: 200 });
  };
  await attempt("CG-1", "FAILED");
  await attempt("CG-2", "CANCELLED");
  const original = attempts.get("CG-1");
  if (original === undefined) {
    throw new Error("First transaction was not recorded");
  }
  const paid = statusOf("CG-1", "PAID");
  held = {
    ...held,
    payment: {
      label: "Dobírka",
      method: "CASH_ON_DELIVERY",
      priceMinor: feeMinor,
      status: "UNPAID",
    },
    totalMinor: held.totalMinor + feeMinor,
  };
  comgateStatuses.set("CG-1", paid);
  return { body: push("CG-1", "PAID", { price: paid.price }), original, paid };
};

const confirmedCard = (providerRef: string): HeldOrder["payment"] => ({
  label: "Platba kartou",
  method: "ONLINE_GATEWAY",
  priceMinor: 0,
  provider: "COMGATE",
  providerRef,
  status: "PAID",
});

const receiptFor = (
  id: string,
  fields: Partial<Pick<HeldOrder, "payment" | "status" | "totalMinor">> = {},
) =>
  Response.json({
    entityIds: [id],
    storefrontOrder: { issues: [], lines: [], orderId: id, outcome: "PAYMENT_RECORDED", ...fields },
  });

const paidCommands = () => recordCommands.filter((command) => command.outcome === "PAID");

beforeEach(async () => {
  rstest.resetModules();
  marketLifecycle = "ACTIVE";
  held = {
    clientRequestId,
    contact: { email: "shopper@example.test", name: "Test Shopper" },
    customerAccountId: account.id,
    history: [],
    id: orderId,
    market: { currency: "CZK", marketCode: "AKROS-CZ", marketId: testMarket.marketId },
    number: "OBJ-2026-0056",
    payment: {
      label: "Platba kartou",
      method: "ONLINE_GATEWAY",
      priceMinor: 0,
      status: "PENDING",
    },
    status: "NEW",
    totalMinor: 12_062,
    totalVatMinor: 2093,
    updatedAt: "2026-12-17T10:00:00.000Z",
  };
  paymentChanges = [];
  paymentWrites = 0;
  recordCommands = [];
  ownerReceipt = null;
  attempts = new Map();
  comgateCreateRequests = [];
  comgateStatusRequests = [];
  comgateCancels = [];
  comgateStatuses = new Map();
  nextTransId = 0;
  createRefusal = null;
  ({ POST: changeRoute } = await import("@/app/api/ontos/payments/comgate/change/route"));
  ({ checkComgatePayment: statusRoute, startComgatePayment: startRoute } =
    await import("@/ontos/comgate-start"));
  ({ handleComgateNotification: notifyRoute } = await import("@/ontos/comgate-notify"));
  const createPayment: typeof createComgatePayment = (config, input) =>
    createComgatePayment(config, input, network.origin);
  const readStatus: typeof readComgateStatus = (config, transId) =>
    readComgateStatus(config, transId, network.origin);
  const cancelPayment: typeof cancelComgatePayment = (config, transId) =>
    cancelComgatePayment(config, transId, network.origin);
  const shell = storefrontApiDouble(
    (call) =>
      call.route === "GET /portal-account"
        ? Response.json({ account, state: "authenticated" })
        : new Response(null, { status: 404 }),
    ownerDouble((owner) => {
      if (owner.owner === "commerce-customer-context") {
        return Response.json({ account, state: "authenticated" });
      }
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
              lifecycle: marketLifecycle,
              marketCode: "AKROS-CZ",
              marketRef,
              sellingLegalEntityRef,
              supportedLocales: ["cs"],
            },
          ],
        });
      }
      if (owner.path === "/merchandise/actions/place-storefront-order") {
        const { command } = decodeCommand(owner.query);
        return Match.value(command).pipe(
          Match.tag("ChangeStorefrontPayment", (change) => {
            paymentChanges.push(change);
            if (ownerReceipt !== null) {
              return ownerReceipt;
            }
            const base = { issues: [], lines: [], market: { ...held.market, configured: true } };
            return change.confirmation === undefined
              ? Response.json({
                  entityIds: [],
                  storefrontOrder: {
                    ...base,
                    outcome: "VALID",
                    paymentAlternatives: [confirmation],
                  },
                })
              : Response.json({
                  entityIds: [orderId],
                  storefrontOrder: {
                    ...base,
                    orderId,
                    outcome: "PAYMENT_RECORDED",
                    payment: {
                      label: "Dobírka",
                      method: "CASH_ON_DELIVERY",
                      priceMinor: 4000,
                      status: "UNPAID",
                    },
                    paymentMinor: 4000,
                    paymentStatus: "UNPAID",
                    totalMinor: confirmation.expectedTotalMinor,
                  },
                });
          }),
          Match.tag("StartStorefrontPayment", (startCommand) => startPayment(startCommand)),
          Match.tag("RecordStorefrontPayment", (record) => recordPayment(record)),
          Match.exhaustive,
        );
      }
      if (owner.path === "/reads/records") {
        const view = Option.getOrUndefined(decodeOwnerRead(owner.query))?.view;
        if (view?.storefrontCatalog?.marketId !== undefined) {
          return Response.json({
            market: {
              configured: true,
              currency: held.market.currency,
              marketCode: held.market.marketCode,
              marketId: view.storefrontCatalog.marketId,
            },
            products: [],
            revision: 7,
          });
        }
        if (view?.storefrontPaymentOrder !== undefined) {
          const { orderNumber, providerRef } = view.storefrontPaymentOrder;
          const original = providerRef === undefined ? undefined : attempts.get(providerRef);
          const found = orderNumber === held.number ? (original ?? paymentOrder()) : null;
          return Response.json({ paymentOrder: found, products: [], revision: 7 });
        }
      }
      throw new Error(`Unexpected owner request: ${owner.owner} ${owner.path}`);
    }),
  );
  network = await serveHttp(async (request) => {
    const url = new URL(request.url);
    if (
      url.pathname === "/api/ontos/payments/comgate/change" ||
      url.pathname === "/api/ontos/payments/comgate/start" ||
      url.pathname === "/api/ontos/payments/comgate/status" ||
      url.pathname === "/api/ontos/payments/comgate/notify"
    ) {
      const context = nextRequest(request.url, {
        body: await request.text(),
        headers: request.headers,
        method: request.method,
      });
      try {
        return await context.run(() => {
          if (url.pathname.endsWith("/change")) {
            return changeRoute(context.request);
          }
          if (url.pathname.endsWith("/status")) {
            return statusRoute(context.request, readStatus);
          }
          return url.pathname.endsWith("/start")
            ? startRoute(context.request, createPayment, readStatus, cancelPayment)
            : notifyRoute(context.request, readStatus);
        });
      } finally {
        await context.close();
      }
    }
    if (url.pathname === "/v2.0/payment.json" && request.method === "POST") {
      const payload = decodeCreatePayload(await request.text());
      comgateCreateRequests.push({
        authorization: request.headers.get("authorization"),
        payload,
      });
      if (createRefusal !== null) {
        return Response.json({ code: 1400, message: createRefusal }, { status: 400 });
      }
      nextTransId += 1;
      const transId = `CG-${nextTransId}`;
      return Response.json({
        code: 0,
        message: "OK",
        redirect: `https://payments.comgate.cz/client/instructions/index?id=${transId}`,
        transId,
      });
    }
    if (url.pathname.startsWith("/v2.0/payment/transId/")) {
      const transId = decodeURIComponent(
        url.pathname.slice("/v2.0/payment/transId/".length, -".json".length),
      );
      if (request.method === "DELETE") {
        comgateCancels.push(transId);
        return Response.json({ code: 0, message: "OK" });
      }
      comgateStatusRequests.push({
        authorization: request.headers.get("authorization"),
        transId,
      });
      const status = comgateStatuses.get(transId);
      return status === undefined
        ? Response.json({ code: 1400, message: "Payment not found" })
        : Response.json(status);
    }
    return await shell(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  rstest.stubEnv("AKROS_COMGATE_MERCHANT", merchant);
  rstest.stubEnv("AKROS_COMGATE_SECRET", secret);
  rstest.stubEnv("AKROS_COMGATE_TEST", "true");
});

afterEach(async () => {
  try {
    await network.idle();
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

describe("Comgate online card payment", () => {
  it.each([
    "Access from unauthorized location [192.0.2.7]!",
    "Access from unauthorized location [private detail]!",
  ] as const)("reports Comgate refusal safely: %s", async (message) => {
    createRefusal = message;
    const warning = rstest.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await start({ clientRequestId, orderId });
      expect(response.status).toBe(502);

      expect(recordCommands).toEqual([]);
      expect(comgateCreateRequests).toHaveLength(1);
      expect(comgateCreateRequests[0]?.payload).toMatchObject({
        price: 12_062,
        refId: "OBJ-2026-0056",
      });
      expect(await response.json()).not.toHaveProperty("paymentRedirectUrl");
      expect(warning.mock.calls.flat()).toContainEqual(expect.objectContaining({ code: 1400 }));
      expect(JSON.stringify(warning.mock.calls)).not.toContain("private detail");
    } finally {
      warning.mockRestore();
    }
  });

  it("starts a payment for the order's exact total and currency and stores its transId", async () => {
    const response = await start({ clientRequestId, orderId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      paymentRedirectUrl: "https://payments.comgate.cz/client/instructions/index?id=CG-1",
    });
    expect(comgateCreateRequests).toHaveLength(1);
    expect(comgateCreateRequests[0]?.authorization).toBe(basicAuth);
    expect(comgateCreateRequests[0]?.payload).toMatchObject({
      country: "CZ",
      curr: "CZK",
      email: "shopper@example.test",
      fullName: "Test Shopper",
      label: "AKROS",
      method: "CARD_ALL",
      price: 12_062,
      refId: "OBJ-2026-0056",
      test: true,
      url_cancelled: `${network.origin}/cs/potvrzeni-objednavky?order=${orderId}`,
      url_paid: `${network.origin}/cs/potvrzeni-objednavky?order=${orderId}`,
      url_pending: `${network.origin}/cs/potvrzeni-objednavky?order=${orderId}`,
    });
    expect(held.payment).toMatchObject({
      provider: "COMGATE",
      providerRef: "CG-1",
      status: "PENDING",
    });
    expect(recordCommands).toEqual([
      {
        _tag: "RecordStorefrontPayment",
        orderId,
        outcome: "PENDING",
        provider: "COMGATE",
        providerRef: "CG-1",
      },
    ]);
  });

  it("never redirects to a pending payment in an unsupported currency", async () => {
    held = {
      ...held,
      market: { ...held.market, currency: "USD" },
      payment: { ...held.payment, provider: "COMGATE", providerRef: "CG-1", status: "PENDING" },
    };
    const response = await start({ clientRequestId, orderId });
    expect(response.status).toBe(409);
    expect(comgateCreateRequests).toEqual([]);
    expect(recordCommands).toEqual([]);
  });

  it("uses the order's market currency (EUR) in the Comgate payment", async () => {
    held = { ...held, market: { ...held.market, currency: "EUR" }, totalMinor: 1234 };
    const response = await start({ clientRequestId, orderId });
    expect(response.status).toBe(200);
    expect(comgateCreateRequests[0]?.payload).toMatchObject({
      country: "SK",
      curr: "EUR",
      price: 1234,
    });
  });

  it("refuses a forged PAID notify when the status API says the transaction is not paid", async () => {
    held = {
      ...held,
      payment: {
        ...held.payment,
        provider: "COMGATE",
        providerRef: "CG-1",
        status: "PENDING",
      },
    };
    comgateStatuses.set("CG-1", statusOf("CG-1", "CANCELLED"));
    const response = await notify(push("CG-1", "PAID"));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(held.payment.status).toBe("PENDING");
    expect(recordCommands).toEqual([]);
  });

  it("refuses a push with a wrong secret without consulting the status API", async () => {
    held = {
      ...held,
      payment: {
        ...held.payment,
        provider: "COMGATE",
        providerRef: "CG-1",
        status: "PENDING",
      },
    };
    comgateStatuses.set("CG-1", statusOf("CG-1", "PAID"));
    const response = await notify(push("CG-1", "PAID", { secret: "forged" }));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(comgateStatusRequests).toEqual([]);
    expect(held.payment.status).toBe("PENDING");
  });

  it("records a verified PAID notify once and acknowledges Comgate", async () => {
    held = {
      ...held,
      payment: {
        ...held.payment,
        provider: "COMGATE",
        providerRef: "CG-1",
        status: "PENDING",
      },
    };
    comgateStatuses.set("CG-1", statusOf("CG-1", "PAID"));
    const response = await notify(push("CG-1", "PAID"));
    expect(response.status).toBe(200);
    expect(new URLSearchParams(await response.text()).get("code")).toBe("0");
    expect(held.payment).toMatchObject({
      provider: "COMGATE",
      providerRef: "CG-1",
      status: "PAID",
    });
    expect(paymentWrites).toBe(1);
    const lastRecord = Match.value(recordCommands.at(-1)).pipe(
      Match.when(undefined, () => {}),
      Match.tag("RecordStorefrontPayment", ({ _tag, ...fields }) => fields),
      Match.exhaustive,
    );
    expect(lastRecord).toEqual({
      orderId,
      outcome: "PAID",
      provider: "COMGATE",
      providerRef: "CG-1",
    });
    expect(comgateStatusRequests).toEqual([
      {
        authorization: basicAuth,
        transId: "CG-1",
      },
    ]);
  });

  it("a duplicate notify changes nothing", async () => {
    held = {
      ...held,
      payment: {
        ...held.payment,
        provider: "COMGATE",
        providerRef: "CG-1",
        status: "PENDING",
      },
    };
    comgateStatuses.set("CG-1", statusOf("CG-1", "PAID"));
    const first = await notify(push("CG-1", "PAID"));
    expect(first.status).toBe(200);
    const paid = held;
    const writes = paymentWrites;
    const response = await notify(push("CG-1", "PAID"));
    expect(response.status).toBe(200);
    expect(held).toEqual(paid);
    expect(paymentWrites).toBe(writes);
  });

  it("refuses a PAID notify whose amount does not match the order", async () => {
    held = {
      ...held,
      payment: {
        ...held.payment,
        provider: "COMGATE",
        providerRef: "CG-1",
        status: "PENDING",
      },
    };
    comgateStatuses.set("CG-1", statusOf("CG-1", "PAID", { price: "100" }));
    const response = await notify(push("CG-1", "PAID"));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(held.payment.status).toBe("PENDING");
    expect(recordCommands).toEqual([]);
  });

  it("a cancelled payment lets the shopper pay again with a new transaction", async () => {
    const first = await start({ clientRequestId, orderId });
    expect(first.status).toBe(200);
    expect(held.payment).toMatchObject({
      provider: "COMGATE",
      providerRef: "CG-1",
      status: "PENDING",
    });
    comgateStatuses.set("CG-1", statusOf("CG-1", "CANCELLED"));
    const cancelled = await notify(push("CG-1", "CANCELLED"));
    expect(cancelled.status).toBe(200);
    expect(held.payment).toMatchObject({
      provider: "COMGATE",
      providerRef: "CG-1",
      status: "CANCELLED",
    });
    const retry = await start({ clientRequestId, orderId });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({
      paymentRedirectUrl: "https://payments.comgate.cz/client/instructions/index?id=CG-2",
    });
    expect(comgateCreateRequests).toHaveLength(2);
    expect(held.payment).toMatchObject({
      provider: "COMGATE",
      providerRef: "CG-2",
      status: "PENDING",
    });
    comgateStatuses.set("CG-2", statusOf("CG-2", "PAID"));
    const paid = await notify(push("CG-2", "PAID"));
    expect(paid.status).toBe(200);
    expect(held.payment).toMatchObject({
      provider: "COMGATE",
      providerRef: "CG-2",
      status: "PAID",
    });
  });

  it("looks up a delayed Comgate success by the original transaction after retrying", async () => {
    const first = await start({ clientRequestId, orderId });
    expect(first.status).toBe(200);
    comgateStatuses.set("CG-1", statusOf("CG-1", "CANCELLED"));
    const cancelled = await notify(push("CG-1", "CANCELLED"));
    expect(cancelled.status).toBe(200);
    const retried = await start({ clientRequestId, orderId });
    expect(retried.status).toBe(200);
    expect(held.payment.providerRef).toBe("CG-2");
    comgateStatuses.set("CG-unknown", statusOf("CG-unknown", "PAID"));
    const denied = await notify(push("CG-unknown", "PAID"));
    expect(denied.status).toBe(409);
    expect(held.payment.status).toBe("PENDING");
    comgateStatuses.set("CG-1", statusOf("CG-1", "PAID"));
    const settled = await notify(push("CG-1", "PAID"));
    expect(settled.status).toBe(200);
    expect(held.payment).toMatchObject({ providerRef: "CG-1", status: "PAID" });
    expect(paidCommands()).toHaveLength(1);
  });

  it.each([4000, 0])(
    "verifies the original 1,130 CZK after retry and COD (fee %i), including replay",
    async (fee) => {
      const { body, original } = await switchedToCod(fee);
      expect(held.totalMinor).toBe(113_000 + fee);
      expect(original).toMatchObject({
        currency: "CZK",
        payment: { status: "FAILED" },
        totalMinor: 113_000,
      });
      ownerReceipt = receiptFor(orderId, { payment: confirmedCard("CG-1"), totalMinor: 113_000 });
      await expect(notify(body)).resolves.toMatchObject({ status: 200 });
      // The owner projects this attempt as paid on the next read, independently of the current method.
      original.payment.status = "PAID";
      await expect(notify(body)).resolves.toMatchObject({ status: 200 });
      expect(comgateStatusRequests.slice(-2)).toEqual([
        { authorization: basicAuth, transId: "CG-1" },
        { authorization: basicAuth, transId: "CG-1" },
      ]);
      expect(paidCommands()).toEqual([
        {
          _tag: "RecordStorefrontPayment",
          orderId,
          outcome: "PAID",
          provider: "COMGATE",
          providerRef: "CG-1",
        },
      ]);
    },
  );

  it("refuses the COD total and inconsistent push amounts or currencies for the original card attempt", async () => {
    const { paid } = await switchedToCod(4000);
    // Even matching provider messages for the current COD total cannot confirm the card payment.
    comgateStatuses.set("CG-1", statusOf("CG-1", "PAID"));
    await expect(notify(push("CG-1", "PAID"))).resolves.toMatchObject({ status: 409 });
    comgateStatuses.set("CG-1", paid);
    await expect(notify(push("CG-1", "PAID"))).resolves.toMatchObject({ status: 409 });
    await expect(
      notify(push("CG-1", "PAID", { curr: "EUR", price: paid.price })),
    ).resolves.toMatchObject({ status: 409 });
    expect(paidCommands()).toEqual([]);
  });

  it("accepts a cancelled order's accounting receipt once without recording a new sale", async () => {
    const { body, original } = await switchedToCod(4000);
    held.status = "CANCELLED";
    ownerReceipt = receiptFor(orderId, { status: "CANCELLED" });
    await expect(notify(body)).resolves.toMatchObject({ status: 200 });
    original.payment.status = "PAID";
    await expect(notify(body)).resolves.toMatchObject({ status: 200 });
    expect(paidCommands()).toHaveLength(1);
    expect(held.status).toBe("CANCELLED");
    expect(held.payment.status).toBe("UNPAID");
  });

  it("does not acknowledge or decide a COD collection the owner refuses after handoff", async () => {
    const { body } = await switchedToCod(4000);
    held.status = "SHIPPED";
    ownerReceipt = Response.json(refused("ORDER_NOT_PAYABLE"));
    await expect(notify(body)).resolves.toMatchObject({ status: 409 });
    expect(paidCommands()).toHaveLength(1);
    expect(held.payment).toMatchObject({ method: "CASH_ON_DELIVERY", status: "UNPAID" });
  });

  it("does not acknowledge a recording receipt for a different order or retry", async () => {
    const { body } = await switchedToCod(4000);
    ownerReceipt = receiptFor("wrong-order");
    await expect(notify(body)).resolves.toMatchObject({ status: 503 });
    ownerReceipt = receiptFor(orderId, { payment: confirmedCard("CG-2") });
    await expect(notify(body)).resolves.toMatchObject({ status: 503 });
  });

  it("acknowledges the provider's still-pending transaction without another pending record", async () => {
    await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
    comgateStatuses.set("CG-1", statusOf("CG-1", "AUTHORIZED"));
    await expect(notify(push("CG-1", "PENDING"))).resolves.toMatchObject({ status: 200 });
    expect(comgateStatusRequests).toHaveLength(1);
    expect(recordCommands.map((command) => command.outcome)).toEqual(["PENDING"]);
  });

  it("never creates a second payment when the pending reference is missing", async () => {
    held.payment = { ...held.payment, provider: "COMGATE", status: "PENDING" };
    const blocked = await start({ clientRequestId, orderId });
    expect(blocked.status).toBe(409);
    expect(comgateCreateRequests).toEqual([]);
    expect(recordCommands).toEqual([]);
  });

  it("ignores delayed pending results but accepts verified late payment on the same attempt", async () => {
    const transId = "CG-1";
    held.payment = {
      ...held.payment,
      provider: "COMGATE",
      providerRef: transId,
      status: "CANCELLED",
    };
    const deliver = async (status: "PAID" | "PENDING") => {
      comgateStatuses.set(transId, statusOf(transId, status));
      const response = await notify(push(transId, status));
      expect(response.status).toBe(200);
    };
    await deliver("PENDING");
    await deliver("PAID");
    await deliver("PENDING");
    expect(recordCommands.map((command) => command.outcome)).toEqual(["PAID"]);
    expect(held.payment.status).toBe("PAID");
    const blocked = await start({ clientRequestId, orderId });
    expect(blocked.status).toBe(409);
    expect(comgateCreateRequests).toEqual([]);
  });

  it("resumes a pending Comgate attempt by its stored transId without creating another payment", async () => {
    held = {
      ...held,
      payment: {
        ...held.payment,
        provider: "COMGATE",
        providerRef: "CG-9",
        status: "PENDING",
      },
    };
    comgateStatuses.set("CG-9", statusOf("CG-9", "PENDING"));
    const response = await start({ clientRequestId, orderId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      paymentRedirectUrl: "https://payments.comgate.cz/CG-9",
    });
    expect(comgateCreateRequests).toEqual([]);
    expect(recordCommands).toEqual([]);
  });

  it("a payment cancelled at the gateway is paid again without any notification", async () => {
    await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
    comgateStatuses.set("CG-1", statusOf("CG-1", "CANCELLED"));
    const retry = await start({ clientRequestId, orderId });
    expect(await retry.json()).toEqual({
      paymentRedirectUrl: "https://payments.comgate.cz/client/instructions/index?id=CG-2",
    });
    expect(held.history).toEqual(["PENDING->PENDING", "PENDING->CANCELLED", "CANCELLED->PENDING"]);
    expect(held.payment).toMatchObject({ providerRef: "CG-2", status: "PENDING" });
    // The first payment's notification arrives only now.
    await expect(notify(push("CG-1", "CANCELLED"))).resolves.toMatchObject({ status: 200 });
    expect(held.payment).toMatchObject({ providerRef: "CG-2", status: "PENDING" });
    expect(paymentWrites).toBe(3);
  });

  it("two overlapping retries of a cancelled payment open the same one new payment", async () => {
    await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
    comgateStatuses.set("CG-1", statusOf("CG-1", "CANCELLED"));
    comgateStatuses.set("CG-2", statusOf("CG-2", "PENDING"));
    const retries = await Promise.all([
      start({ clientRequestId, orderId }),
      start({ clientRequestId, orderId }),
    ]);
    expect(retries.map(({ status }) => status)).toEqual([200, 200]);
    const links = await Promise.all(retries.map(async (retry) => await retry.text()));
    expect(links.every((link) => link.includes("CG-2"))).toBe(true);
    expect(comgateCreateRequests).toHaveLength(2);
    expect(held.payment).toMatchObject({ providerRef: "CG-2", status: "PENDING" });
  });

  it("cancels a created payment the owner did not register and gives its link to nobody", async () => {
    ownerReceipt = Response.json({ code: "merchandise_conflict", status: 409 }, { status: 409 });
    const response = await start({ clientRequestId, orderId });
    expect(response.ok).toBe(false);
    expect(await response.text()).not.toContain("CG-1");
    expect(comgateCancels).toEqual(["CG-1"]);
  });

  it("records a payment without notification once; a late notification and a retry change nothing", async () => {
    await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
    comgateStatuses.set("CG-1", statusOf("CG-1", "PAID"));
    const checked = await start({ clientRequestId, orderId }, "status");
    expect(await checked.json()).toEqual({ paymentStatus: "PAID" });
    expect(held.payment).toMatchObject({ providerRef: "CG-1", status: "PAID" });
    await expect(notify(push("CG-1", "PAID"))).resolves.toMatchObject({ status: 200 });
    await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 409 });
    expect(paidCommands()).toHaveLength(1);
    expect(comgateCreateRequests).toHaveLength(1);
  });

  it("continuing a payment that was paid meanwhile records it and opens nothing", async () => {
    await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
    comgateStatuses.set("CG-1", statusOf("CG-1", "PAID"));
    await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 409 });
    expect(held.payment.status).toBe("PAID");
    expect(comgateCreateRequests).toHaveLength(1);
  });

  it.each([undefined, "UNKNOWN"])(
    "creates no second payment when Comgate's status is %s",
    async (status) => {
      await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
      if (status !== undefined) {
        comgateStatuses.set("CG-1", statusOf("CG-1", status));
      }
      await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 503 });
      expect(comgateCreateRequests).toHaveLength(1);
      expect(held.payment).toMatchObject({ providerRef: "CG-1", status: "PENDING" });
    },
  );

  it("checks an order only for the shopper who placed it", async () => {
    await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
    comgateStatuses.set("CG-1", statusOf("CG-1", "PAID"));
    const foreign = { clientRequestId: "sf-00000000-0000-4000-8000-000000000000", orderId };
    await expect(start(foreign, "status")).resolves.toMatchObject({ status: 404 });
    expect(comgateStatusRequests).toEqual([]);
    expect(held.payment.status).toBe("PENDING");
  });
});

const changePayment = (fields: {
  confirmation?: {
    expectedPaymentPriceMinor: number;
    expectedTotalMinor: number;
    paymentMethod: string;
  };
  customerAccountId?: string;
  marketId?: string;
}) =>
  ask("/api/ontos/payments/comgate/change", {
    body: JSON.stringify({ clientRequestId, orderId, ...fields }),
    headers: {
      "content-type": "application/json",
      origin: network.origin,
      "x-akros-market-locale": "cs",
    },
    method: "POST",
  });

it("previews and confirms a fee on the same guest order without creating a Comgate transaction", async () => {
  const preview = await changePayment({ customerAccountId: "forged", marketId: "other" });
  expect(preview.status).toBe(200);
  expect(await preview.json()).toEqual({ options: [confirmation], orderId });
  const saved = await changePayment({ confirmation });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ changed: confirmation, orderId });
  const proof = {
    _tag: "ChangeStorefrontPayment",
    clientRequestId,
    marketId: testMarket.marketId,
    orderId,
  };
  expect(paymentChanges).toEqual([proof, { ...proof, confirmation }]);
  expect(comgateCreateRequests).toEqual([]);
  expect(comgateStatusRequests).toEqual([]);
  expect(recordCommands).toEqual([]);
});

it("changes no payment in a market suspended since, and still records a payment already made", async () => {
  await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
  await expect(changePayment({})).resolves.toMatchObject({ status: 200 });
  marketLifecycle = "SUSPENDED";
  await expect(changePayment({ confirmation })).resolves.toMatchObject({ status: 409 });
  expect(paymentChanges).toHaveLength(1);
  comgateStatuses.set("CG-1", statusOf("CG-1", "PAID"));
  await expect(notify(push("CG-1", "PAID"))).resolves.toMatchObject({ status: 200 });
  expect(held.payment.status).toBe("PAID");
});

it("requires a supported choice and matching owner receipt, even on a lost response", async () => {
  const invalid = await changePayment({
    confirmation: { ...confirmation, paymentMethod: "ONLINE_GATEWAY" },
  });
  expect(invalid.status).toBe(400);
  expect(paymentChanges).toEqual([]);
  ownerReceipt = Response.json(refused("PAYMENT_PRICE_CHANGED"));
  await expect(changePayment({ confirmation })).resolves.toMatchObject({ status: 409 });
  ownerReceipt = null;
  await expect(
    changePayment({ confirmation: { ...confirmation, expectedTotalMinor: 113_000 } }),
  ).resolves.toMatchObject({ status: 502 });
  expect(comgateCreateRequests).toEqual([]);
});

it("never treats an unknown lookup status as permission to try a different method", async () => {
  await expect(start({ clientRequestId, orderId })).resolves.toMatchObject({ status: 200 });
  comgateStatuses.set("CG-1", statusOf("CG-1", "UNKNOWN"));
  await expect(notify(push("CG-1", "FAILED"))).resolves.toMatchObject({ status: 409 });
  expect(recordCommands.map(({ outcome }) => outcome)).toEqual(["PENDING"]);
});

it("uses the portal account only, never the customer id supplied by the browser", async () => {
  const request = (cookie: string) =>
    ask("/api/ontos/payments/comgate/change", {
      body: JSON.stringify({ customerAccountId: "foreign", orderId }),
      headers: {
        "content-type": "application/json",
        cookie,
        origin: network.origin,
        "x-akros-market-locale": "cs",
      },
      method: "POST",
    });
  await expect(request("")).resolves.toMatchObject({ status: 404 });
  expect(paymentChanges).toEqual([]);
  await expect(request("commerce-portal.session_token=admitted")).resolves.toMatchObject({
    status: 200,
  });
  expect(paymentChanges).toEqual([
    {
      _tag: "ChangeStorefrontPayment",
      customerAccountId: account.id,
      marketId: testMarket.marketId,
      orderId,
    },
  ]);
  expect(comgateCreateRequests).toEqual([]);
});
