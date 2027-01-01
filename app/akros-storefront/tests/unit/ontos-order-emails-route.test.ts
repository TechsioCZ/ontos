import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { GET } from "@/app/api/ontos/order-emails/route";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";

const eventLabel = "fixture-event";
let dispatcher: Awaited<ReturnType<typeof serveHttp>>;
let storefront: Awaited<ReturnType<typeof serveHttp>>;
let dispatcherClosed = false;
let dispatcherReply: () => Response;

beforeEach(async () => {
  dispatcherReply = () =>
    Response.json({
      deliveries: [
        {
          event: "ORDER_CREATED",
          eventLabel,
          recipient: "leak@x.cz",
          sentAt: "2026-10-21T08:41:00.000Z",
          status: "SENT",
          subjectId: "x",
        },
      ],
      orderEmailsSince: "2026-10-01T00:00:00.000Z",
    });
  dispatcher = await serveHttp(() => dispatcherReply());
  dispatcherClosed = false;
  rstest.stubEnv("ONTOS_SHELL_URL", dispatcher.origin);
  storefront = await serveHttp(async (request) => {
    const context = nextRequest(request.url, { headers: request.headers });
    try {
      return await context.run(() => GET(context.request));
    } finally {
      await context.close();
    }
  });
});

afterEach(async () => {
  try {
    await storefront.close();
    if (!dispatcherClosed) {
      await dispatcher.close();
    }
  } finally {
    rstest.unstubAllEnvs();
  }
});

const get = (orderNumber: string, email: string | null = "pavel@zakaznik.example") => {
  const query = new URLSearchParams({ orderNumber });
  if (email !== null) {
    query.set("email", email);
  }
  return fetch(`${storefront.origin}/api/ontos/order-emails?${query.toString()}`);
};

const disconnectDispatcher = async () => {
  await dispatcher.close();
  dispatcherClosed = true;
};

describe("order e-mail status route", () => {
  it("continues only the trace of its request at the dispatcher", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    await fetch(
      `${storefront.origin}/api/ontos/order-emails?orderNumber=OBJ-2026-0026&email=pavel@zakaznik.example`,
      { headers: { baggage: "a=b", traceparent: `00-${traceId}-00f067aa0ba902b7-00` } },
    );
    await get("OBJ-2026-0026");
    const [traced, untraced] = dispatcher.requests;
    expect(traced?.headers.get("traceparent")).toMatch(
      new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`, "u"),
    );
    expect(traced?.headers.has("baggage")).toBe(false);
    expect(untraced?.headers.has("traceparent")).toBe(false);
  });

  it("returns only the allowed receipt fields from the dispatcher", async () => {
    rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "c0c78a3e-6e2a-57e0-9d0d-86253499fee7");
    const response = await get("OBJ-2026-0026");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      deliveries: [
        {
          event: "ORDER_CREATED",
          eventLabel,
          sentAt: "2026-10-21T08:41:00.000Z",
          status: "SENT",
        },
      ],
      enabled: true,
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    await dispatcher.idle();
    expect(dispatcher.requests.map((request) => request.url)).toContain(
      `${dispatcher.origin}/shell-super-app-api/email/deliveries?source=akros-order&subjectNumber=OBJ-2026-0026&recipient=pavel%40zakaznik.example&legalEntityId=c0c78a3e-6e2a-57e0-9d0d-86253499fee7`,
    );
  });

  it("keeps payment receipts distinct from order processing", async () => {
    const events = ["CONFIRMED", "PAYMENT_PENDING", "PAYMENT_CONFIRMED"];
    dispatcherReply = () =>
      Response.json({
        deliveries: events.map((event) => ({ event, status: "SENT" })),
        orderEmailsSince: "2026-10-01T00:00:00.000Z",
      });
    const response = await get("OBJ-2026-0026");
    expect(await response.json()).toEqual({
      deliveries: events.map((event) => ({
        event,
        eventLabel: null,
        sentAt: null,
        status: "SENT",
      })),
      enabled: true,
    });
  });

  it("passes through a skipped receipt without exposing private dispatcher fields", async () => {
    dispatcherReply = () =>
      Response.json({
        deliveries: [
          {
            errorTag: "undeliverable_recipient",
            event: "ORDER_CREATED",
            recipient: "guest@example.invalid",
            status: "SKIPPED",
            subjectId: "internal-id",
          },
        ],
        orderEmailsSince: "2026-10-01T00:00:00.000Z",
      });
    const response = await get("OBJ-2026-0026", "guest@example.invalid");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      deliveries: [{ event: "ORDER_CREATED", eventLabel: null, sentAt: null, status: "SKIPPED" }],
      enabled: true,
    });
  });

  it("omits invalid receipts and normalizes optional dispatcher fields", async () => {
    dispatcherReply = () =>
      Response.json({
        deliveries: [
          null,
          { event: "BOGUS", status: "SENT" },
          { event: "SHIPPED", status: "BOGUS" },
          { event: "SHIPPED", eventLabel: "x".repeat(81), sentAt: 123, status: "RETRY" },
        ],
        orderEmailsSince: "2026-10-01T00:00:00.000Z",
      });
    const response = await get("OBJ-2026-0026");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      deliveries: [{ event: "SHIPPED", eventLabel: null, sentAt: null, status: "RETRY" }],
      enabled: true,
    });
  });

  it("answers definitely when the shop's orders get no e-mails at all", async () => {
    dispatcherReply = () => Response.json({ deliveries: [], orderEmailsSince: null });
    const response = await get("OBJ-2026-0026");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deliveries: [], enabled: false });
  });

  it("treats a null dispatcher envelope as a defect, not an outage or an empty receipt list", async () => {
    dispatcherReply = () => Response.json(null);
    const response = await get("OBJ-2026-0026");
    expect(response.status).toBe(502);
  });

  it("does not report a refused request as a passing outage", async () => {
    dispatcherReply = () => Response.json({ error: "invalid_query", status: 400 }, { status: 400 });
    const response = await get("OBJ-2026-0026");
    expect(response.status).toBe(502);
  });

  it("reports a dispatcher outage answer as an outage", async () => {
    dispatcherReply = () =>
      Response.json({ error: "email_unavailable", status: 503 }, { status: 503 });
    const response = await get("OBJ-2026-0026");
    expect(response.status).toBe(503);
  });

  it("rejects malformed order numbers without calling the dispatcher", async () => {
    const response = await get("x");
    expect(response.status).toBe(400);
    await response.json();
    await storefront.idle();
    await dispatcher.idle();
    expect(dispatcher.requests).toHaveLength(0);
  });

  it.each([null, "", "neni-email"])("requires a valid buyer e-mail (%s)", async (email) => {
    const response = await get("OBJ-2026-0026", email);
    expect(response.status).toBe(400);
    await response.json();
    await storefront.idle();
    await dispatcher.idle();
    expect(dispatcher.requests).toHaveLength(0);
  });

  it("answers 503 when the dispatcher is unreachable", async () => {
    await disconnectDispatcher();
    const response = await get("OBJ-2026-0026");
    expect(response.status).toBe(503);
  });
});
