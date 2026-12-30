import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import OrderConfirmationPage from "@/app/potvrzeni-objednavky/page";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { stubStorefrontClient } from "../support/owner-relay";
import { edgeProblem, storefrontApiDouble } from "../support/storefront-api";

const ORDERS = "/currency-aware/merchandise/customer-orders";
const SESSION = "commerce-portal.session_token=fixture";
const order = {
  createdAt: "2026-12-01T12:00:00Z",
  customerAccountId: "customer",
  id: "order-1",
  lines: [],
  number: "OBJ1",
  status: "NEW",
  totalMinor: 100,
  totalVatMinor: 20,
  updatedAt: "2026-12-01T12:00:00Z",
};
let network: Awaited<ReturnType<typeof serveHttp>>;
let reads: string[];
let orders: () => Response;

beforeEach(async () => {
  reads = [];
  orders = () => Response.json({ orders: [order], totalOrders: 1 });
  network = await serveHttp(
    storefrontApiDouble(({ path }) => {
      reads.push(path);
      return path === ORDERS ? orders() : new Response(null, { status: 404 });
    }),
  );
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
});
afterEach(async () => {
  await network.close();
  rstest.unstubAllEnvs();
});

const open = async (cookie: string) => {
  const request = nextRequest(`${network.origin}/cs/potvrzeni-objednavky`, {
    headers: { cookie, host: "shop.test", "x-akros-market-locale": "cs" },
  });
  try {
    const page = await request.run(() =>
      OrderConfirmationPage({ searchParams: Promise.resolve({ order: order.id }) }),
    );
    return JSON.stringify(page);
  } finally {
    await request.close();
  }
};

it("shows a customer's order with the one read that proves the session", async () => {
  expect(await open(SESSION)).toContain(order.number);
  expect(reads).toEqual([ORDERS]);
});

it("shows the guest receipt, not the order, when the session is refused or absent", async () => {
  orders = () => edgeProblem(401, "CUSTOMER_SESSION_INVALID");
  const refused = await open(SESSION);
  expect(refused).toContain(order.id);
  expect(refused).not.toContain(order.number);
  expect(reads).toEqual([ORDERS]);
  expect(await open("")).toBe(refused);
  expect(reads).toEqual([ORDERS]);
});

it("never takes an outage for a guest", async () => {
  orders = () => new Response(null, { status: 500 });
  await expect(open(SESSION)).rejects.toMatchObject({ status: 500 });
});

it("does not find an order that is not the session's", async () => {
  orders = () => Response.json({ orders: [], totalOrders: 0 });
  await expect(open(SESSION)).rejects.toMatchObject({
    digest: expect.stringContaining("404"),
  });
});
