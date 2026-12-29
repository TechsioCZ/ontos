import type { Json } from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { POST } from "@/app/api/ontos/order-status/route";
import { serveHttp } from "../support/http";
import {
  TEST_ACCESS_TOKEN,
  ownerDouble,
  relayedCalls,
  stubStorefrontClient,
} from "../support/owner-relay";
import { nextRequest } from "../support/next-request";

const orderId = "e12a77c6-c624-46bf-88fe-13d8c386e099";
const clientRequestId = "sf-12345678-1234-4234-8234-123456789abc";
const legalEntityId = "71000000-0000-4000-8000-000000000024";
let network: Awaited<ReturnType<typeof serveHttp>>;
let ownerAnswer: Json;

const gatewayRequests = async () => await relayedCalls(network.requests);
const merchandise = ownerDouble(() => Response.json(ownerAnswer));

const ask = async (body: Json, origin = network.origin) => {
  const response = await fetch(`${network.origin}/api/ontos/order-status`, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin },
    method: "POST",
  });
  // The BFF response has arrived before checking that no owner read occurred, or counting reads.
  await network.idle();
  return response;
};

beforeEach(async () => {
  ownerAnswer = {
    orderStatus: {
      id: orderId,
      number: "OBJ-2026-0031",
      status: "PACKING",
      updatedAt: "2026-10-20T21:40:00.000Z",
    },
  };
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/ontos/order-status") {
      const context = nextRequest(request.url, {
        body: await request.text(),
        headers: request.headers,
        method: request.method,
      });
      try {
        return await context.run(() => POST(context.request));
      } finally {
        await context.close();
      }
    }
    return await merchandise(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
});

afterEach(async () => {
  try {
    await network.idle();
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

describe("live order status BFF", () => {
  it("reads only the owner storefrontOrderStatus view and returns its nonfinal state", async () => {
    const response = await ask({ clientRequestId, orderId });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      final: false,
      id: orderId,
      number: "OBJ-2026-0031",
      status: "PACKING",
      updatedAt: "2026-10-20T21:40:00.000Z",
    });
    const reads = await gatewayRequests();
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({
      authorization: `Bearer ${TEST_ACCESS_TOKEN}`,
      method: "POST",
      owner: "merchandise",
      query: {
        view: { storefront: true, storefrontOrderStatus: { clientRequestId, orderId } },
      },
      readName: "records",
    });
  });
  it.each(["akros", "sroubshop"])(
    "limits guest PDF metadata to the shop with guest downloads (%s)",
    async (brand) => {
      rstest.stubEnv("STOREFRONT_BRAND", brand);
      const documents = [
        { file: { byteSize: 1024, filename: "invoice.pdf" }, kind: "INVOICE", number: "INV-1" },
      ];
      ownerAnswer = {
        orderStatus: {
          documents,
          id: orderId,
          number: "OBJ-2026-0031",
          status: "DELIVERED",
          updatedAt: "2026-10-20T21:40:00.000Z",
        },
      };
      const response = await ask({ clientRequestId, orderId });
      expect(response.status).toBe(200);
      const result = await response.json();
      if (brand === "sroubshop") {
        expect(result).toMatchObject({ documents });
      } else {
        expect(result).not.toHaveProperty("documents");
      }
    },
  );
  it("returns the storefront payment method and status with live order status", async () => {
    ownerAnswer = {
      orderStatus: {
        id: orderId,
        number: "OBJ-2026-0031",
        payment: { label: "Platba kartou (demo)", method: "ONLINE_GATEWAY", status: "PAID" },
        status: "PACKING",
        updatedAt: "2026-10-20T21:40:00.000Z",
      },
    };
    const response = await ask({ clientRequestId, orderId });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      payment: { method: "ONLINE_GATEWAY", status: "PAID" },
      status: "PACKING",
    });
  });
  it.each(["CANCELLED", "DELIVERED"])("marks %s orders as final", async (status) => {
    ownerAnswer = {
      orderStatus: {
        id: orderId,
        number: "OBJ-2026-0031",
        status,
        updatedAt: "2026-10-20T21:40:00.000Z",
      },
    };
    const response = await ask({ clientRequestId, orderId });
    expect(await response.json()).toMatchObject({ final: true, id: orderId, status });
  });
  it.each([
    [{ clientRequestId: "bad", orderId }],
    [{ clientRequestId, orderId: "x" }],
    [{ clientRequestId }],
  ])("rejects invalid input %j without reading OntOS", async (body) => {
    const response = await ask(body);
    expect(response.status).toBe(400);
    expect(await gatewayRequests()).toEqual([]);
  });
  it.each([
    { orderStatus: null },
    { orderStatus: { id: "other-order-id", number: "X", status: "NEW", updatedAt: "x" } },
    { orderStatus: { id: orderId, number: "X", status: "LOST", updatedAt: "x" } },
  ])("answers 404 for an unknown or malformed owner answer %j", async (owner) => {
    ownerAnswer = owner;
    const response = await ask({ clientRequestId, orderId });
    expect(response.status).toBe(404);
  });
  it("keeps an absent owner envelope distinct from an unknown order", async () => {
    ownerAnswer = null;
    const response = await ask({ clientRequestId, orderId });
    expect(response.status).toBe(503);
  });
  it("refuses cross-origin calls", async () => {
    const response = await ask({ clientRequestId, orderId }, "https://foreign.example");
    expect(response.status).toBe(403);
    expect(await gatewayRequests()).toEqual([]);
  });
});
