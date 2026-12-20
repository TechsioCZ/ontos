import type { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { POST as completeMockPayment } from "@/app/api/ontos/payments/mock/complete/route";
import {
  mockPaymentReference,
  signMockPaymentToken,
  verifyMockPaymentToken,
} from "@/ontos/mock-payment";
import { serveHttp } from "../support/http";
import { TOKEN_PATH, stubStorefrontClient, tokenAnswer } from "../support/owner-relay";

const session = {
  currency: "CZK" as const,
  locale: "cs",
  orderId: "5a1e8e88-70fc-4ddc-aeab-9faa0162b944",
  orderNumber: "OBJ-2026-0042",
  totalMinor: 13_425,
};
const recordsPath = "/commerce-storefront-api-api/storefront/v1/currency-aware/merchandise/records";
const ordersPath = "/commerce-storefront-api-api/storefront/v1/currency-aware/orders";

let network: Awaited<ReturnType<typeof serveHttp>>;
let orderRequests: { body: unknown; idempotencyKey: string | null; method: string }[];
let actionFails = false;
/** OntOS's answer to the recorded outcome; {} is the edge's answer for a recorded payment in this double. */
let actionAnswer: Schema.Json = {};

const submit = async (token: string, outcome: string) => {
  const form = new FormData();
  form.set("token", token);
  form.set("outcome", outcome);
  return await completeMockPayment(
    new Request("http://shop.test/api/ontos/payments/mock/complete", {
      body: form,
      method: "POST",
    }),
  );
};

beforeEach(async () => {
  orderRequests = [];
  actionFails = false;
  actionAnswer = {};
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === TOKEN_PATH) {
      return tokenAnswer();
    }
    if (path === recordsPath) {
      return Response.json({ revision: 11 });
    }
    if (path === ordersPath) {
      const body: unknown = await request.clone().json();
      orderRequests.push({
        body,
        idempotencyKey: request.headers.get("idempotency-key"),
        method: request.method,
      });
      return actionFails
        ? Response.json({ code: "ACTION_SERVICE_UNAVAILABLE" }, { status: 503 })
        : Response.json(actionAnswer);
    }
    return new Response(null, { status: 404 });
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "71000000-0000-4000-8000-000000000024");
  rstest.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "true");
});

afterEach(async () => {
  try {
    await network.idle();
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

describe("mock hosted payment", () => {
  it("signs and verifies a payment session and rejects a tampered token", () => {
    const token = signMockPaymentToken(session);
    expect(verifyMockPaymentToken(token)).toMatchObject(session);
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(verifyMockPaymentToken(tampered)).toBeNull();
    expect(verifyMockPaymentToken("not-a-token")).toBeNull();
  });

  it("derives a stable provider reference and invocation key per outcome", () => {
    const token = signMockPaymentToken(session);
    const paid = mockPaymentReference(token, "PAID");
    expect(paid.providerRef).toMatch(/^mock-[a-f0-9-]{36}$/u);
    expect(mockPaymentReference(token, "PAID")).toEqual(paid);
    expect(mockPaymentReference(token, "FAILED").providerRef).not.toBe(paid.providerRef);
    expect(paid.invocationKey.length).toBeGreaterThan(8);
  });

  it.each([
    ["en", "/en/order-confirmation"],
    ["sk", "/sk/potvrdenie-objednavky"],
  ])("returns a %s shopper to the confirmation page in their own words", async (locale, page) => {
    const response = await submit(signMockPaymentToken({ ...session, locale }), "PAID");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `${page}?order=${encodeURIComponent(session.orderId)}`,
    );
  });

  it("records a confirmed outcome through the storefront order endpoint and redirects to confirmation", async () => {
    const token = signMockPaymentToken(session);
    const response = await submit(token, "PAID");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/cs/potvrzeni-objednavky?order=${encodeURIComponent(session.orderId)}`,
    );
    expect(orderRequests).toEqual([
      {
        body: {
          command: {
            _tag: "RecordStorefrontPayment",
            orderId: session.orderId,
            outcome: "PAID",
            provider: "MOCK_HOSTED",
            providerRef: mockPaymentReference(token, "PAID").providerRef,
          },
          expectedRevision: 11,
        },
        idempotencyKey: mockPaymentReference(token, "PAID").invocationKey,
        method: "POST",
      },
    ]);
  });

  it("rejects an invalid token or outcome without touching the order endpoint", async () => {
    const responses = await Promise.all([
      submit("broken", "PAID"),
      submit(signMockPaymentToken(session), "REFUNDED"),
    ]);
    expect(responses.map((response) => response.status)).toEqual([400, 400]);
    expect(orderRequests).toEqual([]);
  });

  it("records no payment where the demo gateway is switched off, even with a validly signed session", async () => {
    rstest.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "false");
    const response = await submit(signMockPaymentToken(session), "PAID");
    expect(response.status).toBe(404);
    expect(orderRequests).toEqual([]);
  });

  it("answers 503 when the outcome cannot be recorded so a retry can replay it", async () => {
    actionFails = true;
    const response = await submit(signMockPaymentToken(session), "FAILED");
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(orderRequests).toHaveLength(1);
  });

  it("returns the payer to the gateway, which says a cancelled order took no payment", async () => {
    actionAnswer = {
      issues: [
        { code: "ORDER_NOT_PAYABLE", message: "Objednávka je stornovaná, platbu nelze přijmout." },
      ],
      lines: [],
      outcome: "REJECTED",
    };
    const token = signMockPaymentToken(session);
    const response = await submit(token, "PAID");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `/cs/platba/mock?token=${encodeURIComponent(token)}&refused=not-payable`,
    );
  });
});
