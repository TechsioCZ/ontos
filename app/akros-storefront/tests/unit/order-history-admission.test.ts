import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import OrderDetailPage from "@/app/detail-objednavky/page";
import OrderHistoryPage from "@/app/historie-objednavek/page";
import AccountPage from "@/app/muj-ucet/page";
import TrackingPage from "@/app/sledovani-zasilky/page";
import { readCustomerInvoices } from "@/ontos/customer-orders";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { stubStorefrontClient } from "../support/owner-relay";
import { edgeProblem, storefrontApiDouble } from "../support/storefront-api";

const ORDERS = "/currency-aware/merchandise/customer-orders";
const ACCOUNT = "/portal-account";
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
const pages = {
  detail: () => OrderDetailPage({ searchParams: Promise.resolve({ order: order.id }) }),
  history: () => OrderHistoryPage({ searchParams: Promise.resolve({}) }),
  invoices: () => readCustomerInvoices(1),
  profile: () => AccountPage({}),
  tracking: () => TrackingPage({ searchParams: Promise.resolve({ order: order.id }) }),
};
const names = ["detail", "history", "invoices", "tracking"] as const;

let network: Awaited<ReturnType<typeof serveHttp>>;
let reads: string[];
let orders: () => Response;
let account: () => Response;

beforeEach(async () => {
  reads = [];
  orders = () => Response.json({ orders: [order], totalOrders: 1 });
  account = () => Response.json({ state: "anonymous" });
  network = await serveHttp(
    storefrontApiDouble(({ path }) => {
      if (path === ORDERS || path === ACCOUNT) {
        reads.push(path);
        return path === ORDERS ? orders() : account();
      }
      return new Response(null, { status: 404 });
    }),
  );
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
});
afterEach(async () => {
  await network.close();
  rstest.unstubAllEnvs();
});

const open = async (name: keyof typeof pages, cookie = "commerce-portal.session_token=fixture") => {
  const request = nextRequest(`${network.origin}/cs/historie-objednavek`, {
    headers: { cookie, host: "shop.test", "x-akros-market-locale": "cs" },
  });
  try {
    return await request.run<Promise<unknown>>(pages[name]);
  } finally {
    await request.close();
  }
};

it.each(names)("opens the %s page with the one read that proves the customer", async (name) => {
  await expect(open(name)).resolves.toBeTruthy();
  expect(reads).toEqual([ORDERS]);
});

it.each(names)("sends an expired session from the %s page to the sign-in", async (name) => {
  orders = () => edgeProblem(401, "CUSTOMER_SESSION_INVALID");
  await expect(open(name)).rejects.toMatchObject({
    digest: expect.stringContaining("/cs/prihlaseni"),
  });
  // The refused session is asked about once, never with a renewed storefront token.
  expect(reads).toEqual([ORDERS, ACCOUNT]);
});

it.each(["history", "profile"] as const)(
  "sends a signed-in person without a customer account from the %s page to the registration",
  async (name) => {
    orders = () => edgeProblem(401, "CUSTOMER_SESSION_INVALID");
    account = () => edgeProblem(403, "PROFILE_ACCESS_DENIED");
    await expect(open(name)).rejects.toMatchObject({
      digest: expect.stringContaining("/cs/dokonceni-registrace"),
    });
  },
);

it("asks no owner anything for a visitor without a portal session", async () => {
  await expect(open("history", "staff.session=private")).rejects.toMatchObject({
    digest: expect.stringContaining("/cs/prihlaseni"),
  });
  expect(reads).toEqual([]);
});

it("shows nothing when the answer mixes two customers", async () => {
  orders = () =>
    Response.json({
      orders: [order, { ...order, customerAccountId: "foreign", id: "order-2" }],
      totalOrders: 2,
    });
  await expect(open("history")).rejects.toThrow("malformed");
});
