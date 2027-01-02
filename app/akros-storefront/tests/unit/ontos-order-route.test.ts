import type { CartLine } from "@/features/cart/cart-state";
import { Option, Schema } from "effect";
import { StorefrontCatalogQuerySchema } from "@app/merchandise-storefront-contracts/storefront-records";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { CheckoutDraft } from "@/features/checkout/checkout-state";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";
import { testMarket } from "../support/market-fixture";
import { serveHttp } from "../support/http";
import { ownerDouble, relayedCalls, stubStorefrontClient } from "../support/owner-relay";
import { routeCalls, storefrontApiDouble } from "../support/storefront-api";
import type { OwnerCall } from "../support/owner-relay";
import { nextRequest } from "../support/next-request";
import { verifyMockPaymentToken } from "@/ontos/mock-payment";
import {
  CheckoutMarketError,
  CheckoutTermsError,
  readOrderResponse,
} from "@/ontos/checkout-response";
import { cs } from "@/i18n/cs";

const account = {
  email: "verified@example.test",
  id: "portal-customer-1",
  name: "Customer",
  partyId: "admitted-party-1",
  tenantId: "admitted-tenant",
};

const otherAccount = {
  ...account,
  email: "second@example.test",
  id: "portal-customer-2",
  partyId: "admitted-party-2",
};
const secondSession = "commerce-portal.session_token=second";

let network: Awaited<ReturnType<typeof serveHttp>>;
let authenticated = true;
let unmarketed = false;
/** The path locale the browser sends: it selects the market. */
let marketLocale = "cs";
interface CustomerOrdersFixture {
  orders: { customerAccountId: string }[];
  totalOrders: number;
}
let customerOrders: CustomerOrdersFixture;
let onlinePayment = false;
let pickupOffered = false;
let toptransOffer: { fromMinor?: number; priceMinor: number } | null;
let ownerConfirmation: Schema.JsonObject | null;
let currency = "CZK";
/** What the Market owner answers now; the shop may still hold its earlier ACTIVE answer. */
let marketState: "ACTIVE" | "SUSPENDED" | "RETIRED" | "REPLACED" | "FAILED";
/** The Market owner's answer waits for this. */
let marketGate: Promise<unknown> | null = null;
const buyingCompany = {
  counterpartyId: "company-counterparty",
  name: "První čestná s.r.o.",
  partyId: "company-party",
  permissions: ["counterparty.profile.read"],
  profileId: "company-profile",
};
/** What Commerce says the admitted account buys for. */
let accountCompany: Schema.JsonObject | null = null;
const marketNow = () => ({
  appId: "akros-storefront",
  czechId:
    marketState === "REPLACED" ? "71000000-0000-4000-8000-000000000025" : testMarket.marketId,
  lifecycle: marketState === "REPLACED" ? "ACTIVE" : marketState,
});
/** The portal's answer waits for this: an order that read one owner after another would never get it. */
let admissionGate: Promise<unknown> | null = null;
let cartPriced: () => void = () => {};
/** Issues the owner refuses the order with; null places it. */
let ownerRefusal: Schema.JsonObject[] | null = null;
/** How OntOS settles a submission (AbandonStorefrontSubmission); null: OntOS cannot answer. */
let settlement: Schema.JsonObject | null = null;
/** Matches an owner call whose command is AbandonStorefrontSubmission. */
const isSettleCall = Schema.is(
  Schema.Struct({
    command: Schema.Struct({ _tag: Schema.Literal("AbandonStorefrontSubmission") }),
  }),
);
const decodeCommandObject = Schema.decodeUnknownOption(
  Schema.Struct({ command: Schema.JsonObject }),
);
/** What the Action runtime stored per invocation key: a repeat answers the first reply, another body conflicts. */
const settleInvocations = new Map<string, { body: string; reply: Schema.JsonObject | null }>();
/** OntOS's answer to AbandonStorefrontSubmission; null for any other command. */
const settlementOf = (owner: OwnerCall) => {
  if (!isSettleCall(owner.query)) {
    return null;
  }
  const body = JSON.stringify(owner.query);
  const key = owner.idempotencyKey ?? "";
  const stored = settleInvocations.get(key);
  if (stored !== undefined && stored.body !== body) {
    return Response.json({ code: "action_request_hash_conflict" }, { status: 409 });
  }
  const reply = stored === undefined ? settlement : stored.reply;
  settleInvocations.set(key, { body, reply });
  return reply === null
    ? new Response(null, { status: 503 })
    : Response.json({ entityIds: [], storefrontOrder: reply });
};
interface MockStorefrontOrder {
  orderId: string;
  orderNumber: string;
  outcome: "PLACED";
  payment?: {
    label: string;
    method: string;
    priceMinor: number;
    status: string;
  };
  totalMinor: number;
  totalVatMinor: number;
}
const gatewayReadSchema = Schema.Struct({
  audience: Schema.String,
  query: Schema.Struct({
    at: Schema.optionalKey(Schema.String),
    view: Schema.optionalKey(
      Schema.Struct({
        includeCategories: Schema.optionalKey(Schema.Boolean),
        limit: Schema.optionalKey(Schema.Int),
        orderClientRequestId: Schema.optionalKey(Schema.String),
        ordersLimit: Schema.optionalKey(Schema.Int),
        storefront: Schema.optionalKey(Schema.Boolean),
        storefrontCatalog: Schema.optionalKey(StorefrontCatalogQuerySchema),
        storefrontCheckout: Schema.optionalKey(Schema.Boolean),
        storefrontCustomerOrders: Schema.optionalKey(Schema.JsonObject),
      }),
    ),
  }),
  readName: Schema.String,
});
const parseGatewayRead = Schema.decodeUnknownSync(gatewayReadSchema, { onExcessProperty: "error" });
const actionPath = "/merchandise/actions/place-storefront-order";
const readOf = (owner: OwnerCall) =>
  parseGatewayRead({ audience: owner.owner, query: owner.query, readName: owner.readName });
const noticeCartRead = ({ query }: ReturnType<typeof readOf>) => {
  if (query.view?.storefrontCatalog?.productIds !== undefined) {
    cartPriced();
  }
};
const actions = async () =>
  await relayedCalls(network.requests, (owner) => owner.path === actionPath);
/** The placed order as the owner parses it. */
const actionPayload = async () => {
  const [placed] = await actions();
  return await Response.json(placed?.query).json();
};
const ownerReads = async () => {
  const reads = await relayedCalls(network.requests, (owner) => owner.readName !== undefined);
  return reads.map(readOf);
};
const hasOwnerRead = async (query: Schema.JsonObject) => {
  expect(await ownerReads()).toContainEqual({
    audience: "merchandise",
    query,
    readName: "records",
  });
};

const routeRequest = async (path: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  if (authenticated && !headers.has("cookie")) {
    headers.set("cookie", "commerce-portal.session_token=admitted");
  }
  const response = await fetch(`${network.origin}${path}`, { ...init, headers });
  // A completed real route response and a drained server precede every absence/count assertion.
  await network.idle();
  return response;
};

const checkoutOffer = () => {
  const base = { carrierTrackingAvailable: false, paymentAvailable: onlinePayment };
  if (toptransOffer !== null) {
    return {
      ...base,
      paymentMethods: [
        {
          id: "CASH_ON_DELIVERY",
          priceMinor: 0,
          shippingMethodIds: ["TOPTRANS"],
          title: "Dobírka",
        },
      ],
      shippingMethods: [{ id: "TOPTRANS", title: "TOPTRANS", ...toptransOffer }],
    };
  }
  if (pickupOffered) {
    return {
      ...base,
      paymentMethods: [
        {
          id: "CASH_AT_STORE",
          priceMinor: 0,
          shippingMethodIds: ["OSOBNI_ODBER"],
          title: "Na pobočce",
        },
      ],
      shippingMethods: [
        {
          id: "OSOBNI_ODBER",
          pickupBranches: [{ code: "011", title: "Ostrava" }],
          priceMinor: 0,
          title: "Osobní odběr",
        },
      ],
    };
  }
  const paymentMethods = [
    {
      id: "CASH_ON_DELIVERY",
      priceMinor: 0,
      shippingMethodIds: ["PPL"],
      title: "Platba v hotovosti",
    },
  ];
  if (onlinePayment) {
    paymentMethods.push({
      id: "ONLINE_GATEWAY",
      priceMinor: 0,
      shippingMethodIds: ["PPL"],
      title: "Platba kartou (demo)",
    });
  }
  return {
    ...base,
    paymentMethods,
    shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
  };
};

/** The shipping price and payment fee the recap showed; the fixture's owner offers PPL at 129 Kč and free cash. */
let shownTerms: {
  paymentMinor: number;
  shippingFromMinor?: number;
  shippingMinor: number;
  totalMinor?: number;
} | null = {
  paymentMinor: 0,
  shippingMinor: 12_900,
};
beforeEach(async () => {
  // Reset real isolate-local market/catalog caches; no module is replaced.
  rstest.resetModules();
  shownTerms = { paymentMinor: 0, shippingMinor: 12_900 };
  authenticated = true;
  unmarketed = false;
  marketLocale = "cs";
  customerOrders = { orders: [], totalOrders: 0 };
  onlinePayment = false;
  pickupOffered = false;
  toptransOffer = null;
  ownerConfirmation = null;
  currency = "CZK";
  marketState = "ACTIVE";
  marketGate = null;
  accountCompany = null;
  admissionGate = null;
  cartPriced = () => {};
  ownerRefusal = null;
  settlement = { issues: [], lines: [], outcome: "ABANDONED" };
  settleInvocations.clear();
  const checkout = await import("@/app/api/ontos/checkout/route");
  const placement = await import("@/app/api/ontos/orders/placement/route");
  const { GET, POST } = await import("@/app/api/ontos/orders/route");
  // The portal account as the edge answers it; the Market catalog and merchandise as the edge relays them.
  const owners = storefrontApiDouble(
    async (call) => {
      if (call.route !== "GET /portal-account") {
        return new Response(null, { status: 404 });
      }
      await admissionGate;
      if (call.cookie === secondSession) {
        return Response.json({ account: otherAccount, state: "authenticated" });
      }
      return Response.json(
        call.cookie === "commerce-portal.session_token=admitted"
          ? {
              account: accountCompany === null ? account : { ...account, company: accountCompany },
              state: "authenticated",
            }
          : { state: "anonymous" },
      );
    },
    ownerDouble(async (owner) => {
      const { path } = owner;
      if (owner.readName !== undefined) {
        const input = readOf(owner);
        const headers = {};
        if (input.audience === "commerce-market-catalog") {
          await marketGate;
          if (marketState === "FAILED") {
            return new Response(null, { status: 503 });
          }
          const effectivePeriod = { startsAt: "2020-01-01T00:00:00.000Z" };
          const sellingLegalEntityRef = { resourceId: "71000000-0000-4000-8000-000000000024" };
          // The configured AKROS markets: Czechia, Slovakia and the EU region (no member countries defined).
          const entries = [
            {
              jurisdiction: { code: "CZ", kind: "COUNTRY" },
              locale: "cs",
              marketId: marketNow().czechId,
            },
            {
              jurisdiction: { code: "SK", kind: "COUNTRY" },
              locale: "sk",
              marketId: "71000000-0000-4000-8000-000000000026",
            },
            {
              jurisdiction: { code: "EU", kind: "REGION" },
              locale: "en",
              marketId: "71000000-0000-4000-8000-000000000027",
            },
          ].map(({ jurisdiction, locale, marketId }) => ({
            effectivePeriod,
            jurisdictions: [jurisdiction],
            lifecycle: marketNow().lifecycle,
            marketCode: `AKROS-${locale.toUpperCase()}`,
            marketRef: { resourceId: marketId },
            sellingLegalEntityRef,
            supportedLocales: [locale],
          }));
          return Response.json(
            {
              associations: unmarketed
                ? []
                : entries.map((entry) => ({
                    channel: "B2C",
                    effectivePeriod,
                    marketRef: entry.marketRef,
                    sellingLegalEntityRef,
                    storefrontRef: { appId: marketNow().appId, tenantId: account.tenantId },
                  })),
              markets: unmarketed ? [] : entries,
            },
            { headers },
          );
        }
        if (input.audience === "merchandise" && input.readName === "records") {
          if (input.query.view?.storefrontCustomerOrders !== undefined) {
            return Response.json(customerOrders, { headers });
          }
          const marketId = input.query.view?.storefrontCatalog?.marketId;
          noticeCartRead(input);
          const catalog = {
            checkout: checkoutOffer(),
            products: [],
            revision: 7,
            totalProducts: 0,
          };
          if (marketId === undefined) {
            return Response.json(catalog, { headers });
          }
          return Response.json(
            {
              ...catalog,
              market: { configured: true, currency, marketCode: "AKROS-CZ", marketId },
            },
            { headers },
          );
        }
      }
      const settled = path === actionPath ? settlementOf(owner) : null;
      if (settled !== null) {
        return settled;
      }
      if (path === actionPath && ownerRefusal !== null) {
        return Response.json({ storefrontOrder: { issues: ownerRefusal, outcome: "REJECTED" } });
      }
      if (path === actionPath) {
        const storefrontOrder: MockStorefrontOrder = {
          orderId: "order-0001",
          orderNumber: "OBJ-2026-0022",
          outcome: "PLACED",
          totalMinor: 13_425,
          totalVatMinor: 2330,
        };
        if (onlinePayment) {
          storefrontOrder.payment = {
            label: "Platba kartou (demo)",
            method: "ONLINE_GATEWAY",
            priceMinor: 0,
            status: "PENDING",
          };
        }
        return Response.json({ storefrontOrder: ownerConfirmation ?? storefrontOrder });
      }
      throw new Error(`Unexpected owner request: ${owner.method} ${path}`);
    }),
  );
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/ontos/checkout") {
      const context = nextRequest(request.url, { headers: request.headers });
      try {
        return await context.run(() => checkout.GET(context.request));
      } finally {
        await context.close();
      }
    }
    if (path === "/api/ontos/orders/placement") {
      const context = nextRequest(request.url, {
        body: await request.text(),
        headers: request.headers,
        method: "POST",
      });
      try {
        return await context.run(() => placement.POST(context.request));
      } finally {
        await context.close();
      }
    }
    if (path === "/api/ontos/orders") {
      const init: RequestInit = { headers: request.headers, method: request.method };
      if (request.method === "POST") {
        init.body = await request.text();
      }
      const context = nextRequest(request.url, init);
      try {
        return await context.run(() =>
          request.method === "POST" ? POST(context.request) : GET(context.request),
        );
      } finally {
        await context.close();
      }
    }
    return await owners(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "71000000-0000-4000-8000-000000000024");
  rstest.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "true");
});
afterEach(async () => {
  try {
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

const clientRequestId = "sf-12345678-1234-4234-8234-123456789abc";
const comgateMethods = async (code: string, offered = true) => {
  currency = code;
  onlinePayment = offered;
  rstest.stubEnv("AKROS_COMGATE_MERCHANT", "fixture");
  rstest.stubEnv("AKROS_COMGATE_SECRET", "fixture");
  rstest.stubEnv("AKROS_COMGATE_TEST", "true");
  const response = await routeRequest("/api/ontos/checkout", {
    headers: { "x-akros-market-locale": marketLocale },
  });
  expect(response.status).toBe(200);
  const { paymentMethods } = await response.json();
  return paymentMethods;
};

const submit = async (
  company = "Company",
  deliveryId = "PPL",
  overrides: Partial<CheckoutDraft> = {},
  lineDetails: Partial<CartLine> & {
    cutLengthMm?: number;
    pieceCount?: number;
  } = {},
  session?: string,
) => {
  const draft = {
    ...createCheckoutDraft(),
    billing: {
      city: "Brno",
      country: "CZ",
      firstName: "Customer",
      lastName: "Test",
      phone: "+420777123456",
      postalCode: "60200",
      street: "Test 1",
    },
    company,
    deliveryId,
    email: "forged@example.test",
    paymentMethodId: "CASH_ON_DELIVERY",
    ...overrides,
  };
  const headers = new Headers({
    "content-type": "application/json",
    origin: network.origin,
    "x-akros-market-locale": marketLocale,
  });
  if (session !== undefined) {
    headers.set("cookie", session);
  }
  return await routeRequest("/api/ontos/orders", {
    body: JSON.stringify({
      cart: {
        lines: [
          {
            priceExcludingVatMinor: 87,
            priceMinor: 105,
            productId: "product-1",
            quantity: 5,
            vatRate: 21,
            ...lineDetails,
          },
        ],
        version: 3,
      },
      clientRequestId:
        session === undefined ? clientRequestId : "sf-98765432-1234-4234-8234-123456789abc",
      customerAccountId: "attacker",
      draft,
      terms: shownTerms,
    }),
    headers,
    method: "POST",
  });
};
const verifySubmit = async (attempt: number) => {
  const previousReads = await ownerReads();
  const response = await submit();
  expect(response.status).toBe(200);
  const currentReads = await ownerReads();
  const reads = currentReads.slice(previousReads.length);
  // One directory read; the process shares it for 60 s, so the next submit reads none (400f19cd47).
  expect(reads.filter(({ audience }) => audience === "commerce-market-catalog")).toHaveLength(
    attempt === 0 ? 1 : 0,
  );
  const merchandise = reads.filter(({ audience }) => audience === "merchandise");
  // Selected offer, shipping methods and fresh aggregate revision are distinct owner queries. The offer is shared
  // with the directory, so the next submit reads only the shipping methods and a fresh revision.
  const checkoutReads = merchandise.filter(({ query }) => query.view?.storefrontCheckout === true);
  const revisionReads = merchandise.filter(
    ({ query }) => query.view?.storefrontCatalog?.pageSize === 1,
  );
  expect(checkoutReads).toHaveLength(1);
  expect(revisionReads).toHaveLength(1);
  expect(merchandise).toHaveLength(attempt === 0 ? 3 : 2);
  expect(merchandise.map(({ query }) => query.view?.storefrontCatalog?.marketId)).toEqual(
    merchandise.map(() => testMarket.marketId),
  );
};

const sendToptrans = () =>
  submit("", "TOPTRANS", {}, { priceExcludingVatMinor: 80, priceMinor: 97, quantity: 5000 });

/** Leaves the shop holding the market as ACTIVE. */
const openCheckout = async () => {
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
  const checkout = await routeRequest("/api/ontos/checkout", {
    headers: { "x-akros-market-locale": marketLocale },
  });
  expect(checkout.status).toBe(200);
};

describe("real order boundary", () => {
  it.each([true, false])(
    "DOP-14 passes only the shown TOPTRANS estimate and replays it after a tariff change (signed in: %s)",
    async (signedIn) => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
      authenticated = signedIn;
      toptransOffer = { fromMinor: 24_000, priceMinor: 0 };
      const checkout = await routeRequest("/api/ontos/checkout", {
        headers: { "x-akros-market-locale": marketLocale },
      });
      expect(await checkout.json()).toMatchObject({
        shippingMethods: [{ fromMinor: 24_000, id: "TOPTRANS", priceMinor: 0 }],
      });
      shownTerms = {
        paymentMinor: 0,
        shippingFromMinor: 24_000,
        shippingMinor: 0,
        totalMinor: 484_000,
      };
      const original = {
        orderId: "order-0001",
        orderNumber: "OBJ-2026-0022",
        outcome: "PLACED",
        payment: { method: "CASH_ON_DELIVERY", priceMinor: 0 },
        paymentMinor: 0,
        shippingFromMinor: 24_000,
        shippingPriceMinor: 0,
        totalMinor: 484_000,
        totalVatMinor: 84_000,
      };
      ownerConfirmation = original;
      const placed = await readOrderResponse(await sendToptrans());
      expect(placed).toMatchObject({
        shippingFromMinor: 24_000,
        shippingPriceMinor: 0,
        totalMinor: 484_000,
      });
      expect(placed.paymentRedirectUrl).toBeUndefined();
      const { command } = await actionPayload();
      expect(command).toMatchObject({
        contact: { email: signedIn ? account.email : "forged@example.test" },
        expectedPaymentPriceMinor: 0,
        expectedShippingFromMinor: 24_000,
        expectedShippingPriceMinor: 0,
        expectedTotalMinor: 484_000,
        paymentMethod: "CASH_ON_DELIVERY",
        shippingMethod: "TOPTRANS",
      });
      expect(command.customerAccountId).toBe(signedIn ? account.id : undefined);
      expect(command.partyId).toBe(signedIn ? account.partyId : undefined);

      toptransOffer = { priceMinor: 36_000 };
      ownerConfirmation = { ...original, outcome: "REPLAYED" };
      expect(await readOrderResponse(await sendToptrans())).toEqual(placed);
      const calls = await actions();
      expect(calls).toHaveLength(2);
      expect(calls[1].idempotencyKey).toBe(calls[0].idempotencyKey);
      expect(calls[1].query).toEqual(calls[0].query);
    },
  );

  it.each([undefined, 25_000])(
    "leaves a missing or stale estimate (%s) to owner replay and price checks",
    async (shippingFromMinor) => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
      toptransOffer = { fromMinor: 24_000, priceMinor: 0 };
      shownTerms = { paymentMinor: 0, shippingFromMinor, shippingMinor: 0 };
      ownerRefusal = [{ code: "SHIPPING_PRICE_CHANGED" }];
      const response = await submit("", "TOPTRANS");
      expect(response.status).toBe(409);
      await expect(readOrderResponse(response)).rejects.toBeInstanceOf(CheckoutTermsError);
      const { command } = await actionPayload();
      if (shippingFromMinor === undefined) {
        expect(command).not.toHaveProperty("expectedShippingFromMinor");
        // The digest of this exact pre-estimate submission, including the original command field order.
        const calls = await actions();
        expect(calls[0].idempotencyKey).toBe(`sf-${clientRequestId}-1fe2307cca4fed8717b2bb3b`);
      } else {
        expect(command.expectedShippingFromMinor).toBe(shippingFromMinor);
      }
    },
  );

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects malformed estimate %s without a placement",
    async (shippingFromMinor) => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
      toptransOffer = { fromMinor: 24_000, priceMinor: 0 };
      shownTerms = { paymentMinor: 0, shippingFromMinor, shippingMinor: 0 };
      await expect(submit("", "TOPTRANS")).resolves.toMatchObject({ status: 400 });
      expect(await actions()).toHaveLength(0);
    },
  );

  it("refuses a TOPTRANS gateway selection without invoking the owner action", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    toptransOffer = { fromMinor: 24_000, priceMinor: 0 };
    shownTerms = { paymentMinor: 0, shippingFromMinor: 24_000, shippingMinor: 0 };
    await expect(
      submit("", "TOPTRANS", { paymentMethodId: "ONLINE_GATEWAY" }),
    ).resolves.toMatchObject({ status: 400 });
    expect(await actions()).toHaveLength(0);
  });

  it.each([
    { priceMinor: 0 },
    { fromMinor: 0, priceMinor: 0 },
    { fromMinor: 24_000, priceMinor: 36_000 },
  ])("rejects a free or contradictory TOPTRANS offer %j", async (offer) => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    toptransOffer = offer;
    const response = await routeRequest("/api/ontos/checkout", {
      headers: { "x-akros-market-locale": marketLocale },
    });
    expect(response.status).toBe(503);
  });

  it("does not confirm free TOPTRANS when the owner's placement result lost the estimate", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    toptransOffer = { fromMinor: 24_000, priceMinor: 0 };
    shownTerms = { paymentMinor: 0, shippingFromMinor: 24_000, shippingMinor: 0 };
    ownerConfirmation = {
      orderId: "order-0001",
      orderNumber: "OBJ-2026-0022",
      outcome: "PLACED",
      shippingPriceMinor: 0,
      totalMinor: 525,
      totalVatMinor: 90,
    };
    await expect(submit("", "TOPTRANS")).resolves.toMatchObject({ status: 503 });
    expect(await actions()).toHaveLength(1);
  });

  it("forwards the exact cut and the accepted cutting charge on pilot checkout", async () => {
    rstest.stubEnv("ONTOS_AKROS_CUT_PILOT", "true");
    rstest.stubEnv("ULTRAMODERN_DEPLOYMENT_ENVIRONMENT", "development");
    const cut = { cutLengthMm: 1000, pieceCount: 2 };
    const response = await submit(
      "Company",
      "PPL",
      {},
      {
        cut,
        cutQuote: {
          ...cut,
          bars: 1,
          cutCount: 2,
          cuttingGrossMinor: 2420,
          cuttingVatMinor: 420,
          kerfMm: 3,
          productionLengthMm: 6000,
        },
        quantity: 2,
        unit: "m",
        variantId: "variant-profile",
      },
    );
    expect(response.status).toBe(200);
    expect(await actionPayload()).toMatchObject({
      command: { lines: [{ cut, expectedCutGrossMinor: 2420, quantity: 2 }] },
    });
  });

  it("does not turn a cut-to-length request into an ordinary order for the same metres", async () => {
    const response = await submit("Company", "PPL", {}, { cutLengthMm: 2500, pieceCount: 2 });
    expect(response.status).toBe(400);
    expect(await actions()).toHaveLength(0);
  });

  it("refuses an unquoted cut line from the persisted cart without invoking the order action", async () => {
    const response = await submit(
      "Company",
      "PPL",
      {},
      {
        cut: { cutLengthMm: 2500, pieceCount: 2 },
        unit: "m",
        variantId: "variant-profile",
      },
    );
    expect(response.status).toBe(400);
    expect(await actions()).toHaveLength(0);
  });

  it("shares directory and selected offer through checkout and revision reads without switcher fanout", async () => {
    await verifySubmit(0);
    await verifySubmit(1);
    expect(await actions()).toHaveLength(2);
  });

  it("reads the account, shipping offer and the cart's products side by side", async () => {
    const priced = Promise.withResolvers<null>();
    admissionGate = priced.promise;
    cartPriced = () => priced.resolve(null);
    const response = await submit();
    expect(response.status).toBe(200);
    expect(await actionPayload()).toMatchObject({
      command: { customerAccountId: account.id },
      expectedRevision: 7,
    });
  });

  it.each(["SUSPENDED", "RETIRED", "REPLACED"] as const)(
    "refuses an order when the market held as active is %s now",
    async (state) => {
      await openCheckout();
      marketState = state;
      const response = await submit();
      expect(response.status).toBe(409);
      await expect(readOrderResponse(response)).rejects.toBeInstanceOf(CheckoutMarketError);
      expect(await actions()).toHaveLength(0);
    },
  );

  it.each([
    { company: { ...buyingCompany, state: "ACTIVE" }, partyId: buyingCompany.partyId },
    { company: { state: "UNAVAILABLE" }, partyId: account.partyId },
  ])(
    "places the order for the Party of the company the session buys for: $company.state",
    async (buyer) => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
      accountCompany = buyer.company;
      const response = await submit();
      expect(response.status).toBe(200);
      expect(await actionPayload()).toMatchObject({
        command: { customerAccountId: account.id, partyId: buyer.partyId },
      });
    },
  );

  it("places no order when the market cannot be read now, and says to try again", async () => {
    await openCheckout();
    marketState = "FAILED";
    const response = await submit();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ message: cs.server.outage.cart });
    expect(await actions()).toHaveLength(0);
    marketState = "ACTIVE";
    await expect(submit()).resolves.toMatchObject({ status: 200 });
    expect(await actions()).toHaveLength(1);
  });

  it("asks for the market now beside the other reads of the order", async () => {
    await openCheckout();
    const priced = Promise.withResolvers<null>();
    marketGate = priced.promise;
    cartPriced = () => priced.resolve(null);
    await expect(submit()).resolves.toMatchObject({ status: 200 });
    expect(await actions()).toHaveLength(1);
  });

  it("takes a guest order's revision from its shipping offer, without a product read", async () => {
    authenticated = false;
    const response = await submit("", "PPL", { email: "guest@example.test" });
    expect(response.status).toBe(200);
    expect(await actionPayload()).toMatchObject({ expectedRevision: 7 });
    const reads = await ownerReads();
    const merchandise = reads.filter(({ audience }) => audience === "merchandise");
    // The market offer (shared for a minute) and the shipping offer; no product page.
    expect(merchandise).toHaveLength(2);
    expect(
      merchandise.filter(({ query }) => query.view?.storefrontCatalog?.pageSize !== undefined),
    ).toHaveLength(0);
  });

  it("keeps identity, billing and cart separate across simultaneous shopper sessions", async () => {
    const responses = await Promise.all([
      submit("First"),
      submit("Second", "PPL", { email: account.email }, { quantity: 3 }, secondSession),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const placed = await actions();
    expect(placed).toHaveLength(2);
    for (const [session, buyer, company, quantity] of [
      ["commerce-portal.session_token=admitted", account, "First", 5],
      [secondSession, otherAccount, "Second", 3],
    ] as const) {
      expect(placed.find((call) => call.cookie === session)?.query).toMatchObject({
        command: {
          billingCompany: { name: company },
          contact: { email: buyer.email },
          customerAccountId: buyer.id,
          lines: [{ quantity }],
          partyId: buyer.partyId,
        },
      });
    }
  });

  it("forwards only a branch from the fresh pickup offer to the owner", async () => {
    const payment = { paymentMethodId: "CASH_AT_STORE" };
    const stale = await submit("Company", "PPL", { pickupBranch: "011" });
    expect(stale.status).toBe(400);
    pickupOffered = true;
    shownTerms = { paymentMinor: 0, shippingMinor: 0 };
    const missing = await submit("Company", "OSOBNI_ODBER", payment);
    const unavailable = await submit("Company", "OSOBNI_ODBER", {
      ...payment,
      pickupBranch: "006",
    });
    expect([missing.status, unavailable.status]).toEqual([400, 400]);
    expect(await actions()).toHaveLength(0);
    const selected = await submit("Company", "OSOBNI_ODBER", { ...payment, pickupBranch: "011" });
    expect(selected.status).toBe(200);
    expect(await actionPayload()).toMatchObject({
      command: {
        expectedShippingPriceMinor: 0,
        pickupBranch: "011",
        shippingMethod: "OSOBNI_ODBER",
      },
    });
  });

  it("places against fresh revision using admitted identity and owner shipping prices, not browser identity", async () => {
    const response = await submit();
    expect(response.status).toBe(200);
    const admissionSource = await routeCalls(network.requests);
    const admission = admissionSource.find((call) => call.route === "GET /portal-account");
    expect(admission?.origin).toBe(network.origin);
    expect(admission?.cookie).toBe("commerce-portal.session_token=admitted");
    // The storefront client is admitted only on the narrow storefront-order Action, never on apply-command.
    const placed = await actions();
    expect(placed).toHaveLength(1);
    // The signed-in order carries the session, so the edge admits exactly that customer.
    expect(placed[0]?.cookie).toBe("commerce-portal.session_token=admitted");
    const payload = await actionPayload();
    expect(payload).toMatchObject({
      command: {
        billingCompany: { name: "Company" },
        clientRequestId,
        contact: { email: account.email },
        customerAccountId: account.id,
        expectedShippingPriceMinor: 12_900,
        // Net first: the order states the net unit price the shopper saw, never the gross one.
        lines: [expect.objectContaining({ expectedUnitPriceMinor: 87, quantity: 5 })],
        note: "",
        partyId: account.partyId,
        shippingMethod: "PPL",
        // The market the server resolved for this request, never a browser-sent id.
        marketId: testMarket.marketId,
      },
      expectedRevision: 7,
    });
    // Shipping prices are read for the same market (converted into its currency by merchandise).
    await hasOwnerRead({
      view: {
        storefront: true,
        storefrontCatalog: {
          includeCategories: false,
          marketId: testMarket.marketId,
          mode: "categories",
        },
        storefrontCheckout: true,
      },
    });
    expect(JSON.stringify(payload)).not.toMatch(/DEMO|simulace|forged|attacker/u);
  });
  it.each(["CZK", "EUR", "PLN"])("offers Comgate for %s", async (code) => {
    expect(await comgateMethods(code)).toContainEqual(
      expect.objectContaining({ id: "ONLINE_GATEWAY" }),
    );
  });
  it("does not add card payment when Merchandise omits it despite a configured gateway", async () => {
    expect(await comgateMethods("CZK", false)).toEqual([
      expect.objectContaining({ id: "CASH_ON_DELIVERY" }),
    ]);
    const rejected = await submit("Company", "PPL", { paymentMethodId: "ONLINE_GATEWAY" });
    expect(rejected.status).toBe(400);
    expect(await actions()).toHaveLength(0);
  });
  it("hides Comgate for USD and rejects a forged selection before placement", async () => {
    const paymentMethods = await comgateMethods("USD");
    expect(paymentMethods).not.toContainEqual(expect.objectContaining({ id: "ONLINE_GATEWAY" }));
    expect(paymentMethods).toContainEqual(expect.objectContaining({ id: "CASH_ON_DELIVERY" }));
    const rejected = await submit("Company", "PPL", { paymentMethodId: "ONLINE_GATEWAY" });
    expect(rejected.status).toBe(400);
    expect(await actions()).toHaveLength(0);
  });

  it("does not invent a card offer when the owner has disabled it", async () => {
    const checkout = await routeRequest("/api/ontos/checkout", {
      headers: { "x-akros-market-locale": marketLocale },
    });
    expect(checkout.status).toBe(200);
    const { paymentMethods } = await checkout.json();
    expect(paymentMethods).not.toContainEqual(expect.objectContaining({ id: "ONLINE_GATEWAY" }));
    const rejected = await submit("Company", "PPL", { paymentMethodId: "ONLINE_GATEWAY" });
    expect(rejected.status).toBe(400);
    expect(await actions()).toHaveLength(0);
  });
  it("redirects an online card order to the signed mock hosted payment page", async () => {
    onlinePayment = true;
    const response = await submit("Company", "PPL", { paymentMethodId: "ONLINE_GATEWAY" });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.payment).toMatchObject({ method: "ONLINE_GATEWAY", status: "PENDING" });
    expect(body.paymentRedirectUrl).toMatch(/^\/cs\/platba\/mock\?token=/u);
    const url = new URL(body.paymentRedirectUrl, network.origin);
    const token = url.searchParams.get("token") ?? "";
    expect(verifyMockPaymentToken(token)).toMatchObject({
      currency: "CZK",
      locale: "cs",
      orderId: "order-0001",
      orderNumber: "OBJ-2026-0022",
      totalMinor: 13_425,
    });
  });

  it("rejects checkout before any market exists", async () => {
    unmarketed = true;
    const response = await submit();
    expect(response.status).toBe(404);
    expect(await actions()).toHaveLength(0);
  });
  it.each([false, true])(
    "sends the selected delivery recipient separately from billing contact (different address: %s)",
    async (differentDeliveryAddress: boolean) => {
      const delivery = {
        city: "Praha",
        country: "CZ",
        firstName: "Jana",
        lastName: "Nováková",
        phone: "+420777987654",
        postalCode: "11000",
        street: "Delivery 2",
      };
      const response = await submit("Company", "PPL", { delivery, differentDeliveryAddress });
      expect(response.status).toBe(200);
      expect(await actionPayload()).toMatchObject({
        command: {
          billingAddress: { city: "Brno", country: "CZ", postalCode: "60200", street: "Test 1" },
          contact: { email: account.email, name: "Customer Test", phone: "+420777123456" },
          deliveryAddress: differentDeliveryAddress
            ? {
                city: delivery.city,
                country: delivery.country,
                postalCode: delivery.postalCode,
                street: delivery.street,
              }
            : { city: "Brno", country: "CZ", postalCode: "60200", street: "Test 1" },
          deliveryRecipient: differentDeliveryAddress
            ? { firstName: delivery.firstName, lastName: delivery.lastName, phone: delivery.phone }
            : { firstName: "Customer", lastName: "Test", phone: "+420777123456" },
        },
      });
    },
  );
  it.each(["firstName", "lastName", "phone"] as const)(
    "rejects invalid separate recipient %s before placing an order",
    async (field: "firstName" | "lastName" | "phone") => {
      const delivery = {
        city: "Praha",
        country: "CZ",
        firstName: "Jana",
        lastName: "Nováková",
        phone: "+420777987654",
        postalCode: "11000",
        street: "Delivery 2",
      };
      const response = await submit("Company", "PPL", {
        delivery: { ...delivery, [field]: "" },
        differentDeliveryAddress: true,
      });
      expect(response.status).toBe(400);
      expect(await actions()).toHaveLength(0);
    },
  );
  it("places a guest order without a session: no customer account or Party, contact e-mail from the draft", async () => {
    authenticated = false;
    const response = await submit("", "PPL", { email: " guest@example.test " });
    expect(response.status).toBe(200);
    const payload = await actionPayload();
    expect(payload).toMatchObject({
      command: {
        _tag: "PlaceStorefrontOrder",
        clientRequestId,
        contact: { email: "guest@example.test", name: "Customer Test", phone: "+420777123456" },
        deliveryAddress: { city: "Brno", country: "CZ", postalCode: "60200", street: "Test 1" },
        expectedShippingPriceMinor: 12_900,
        shippingMethod: "PPL",
      },
      expectedRevision: 7,
    });
    expect(payload.command).not.toHaveProperty("customerAccountId");
    expect(payload.command).not.toHaveProperty("partyId");
    expect(payload.command).not.toHaveProperty("billingCompany");
    expect(JSON.stringify(payload)).not.toMatch(/attacker/u);
  });
  it("rejects a guest order without a valid contact e-mail", async () => {
    authenticated = false;
    const response = await submit("Company", "PPL", { email: "" });
    expect(response.status).toBe(400);
    expect(await actions()).toHaveLength(0);
  });
  it("never refuses on its own read: it forwards the shown prices for the owner to check after its replay lookup", async () => {
    // A retry of a placed order whose answer was lost carries the old prices; only the owner may answer it.
    shownTerms = { paymentMinor: 3900, shippingMinor: 9900, totalMinor: 14_329 };
    const response = await submit();
    expect(response.status).toBe(200);
    expect(await actions()).toHaveLength(1);
    expect(await actionPayload()).toMatchObject({
      command: {
        expectedPaymentPriceMinor: 3900,
        expectedShippingPriceMinor: 9900,
        // The owner's total the recap showed: the owner refuses another one (TOTAL_CHANGED).
        expectedTotalMinor: 14_329,
        paymentMethod: "CASH_ON_DELIVERY",
      },
    });
  });
  it.each(["SHIPPING_PRICE_CHANGED", "PAYMENT_PRICE_CHANGED", "TOTAL_CHANGED"])(
    "surfaces the owner's %s refusal as a typed 409 the checkout reads as changed terms",
    async (code) => {
      ownerRefusal = [{ code, currentUnitPriceMinor: 14_900, expectedUnitPriceMinor: 12_900 }];
      const response = await submit();
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body.issues).toMatchObject([{ code, currentUnitPriceMinor: 14_900 }]);
      await expect(readOrderResponse(Response.json(body, { status: 409 }))).rejects.toBeInstanceOf(
        CheckoutTermsError,
      );
    },
  );
  it("rejects a stale recap below the minimum instead of returning a payment redirect", async () => {
    ownerRefusal = [{ code: "MINIMUM_QUANTITY" }];
    const response = await submit("Company", "PPL");
    expect(response.status).toBe(409);
    expect(await response.clone().json()).toMatchObject({
      issues: [{ code: "MINIMUM_ORDER_VALUE" }],
    });
    await expect(readOrderResponse(response)).rejects.toThrow(/50.*bez DPH/u);
  });
  it("maps a missing VAT registration to the DIČ field, not a missing product", async () => {
    ownerRefusal = [{ code: "NOT_FOUND", field: "billingCompany.dic" }];
    const response = await submit("Company", "PPL", { vatId: "CZ01234567" });
    expect(response.status).toBe(409);
    await expect(readOrderResponse(response)).rejects.toMatchObject({ field: "vatId" });
  });
  it("refuses an order without the shown terms", async () => {
    shownTerms = null;
    const response = await submit();
    expect(response.status).toBe(400);
    expect(await actions()).toHaveLength(0);
  });
  it("rejects a delivery method absent from the current owner configuration", async () => {
    const response = await submit("Company", "zasilkovna");
    expect(response.status).toBe(400);
    expect(await actions()).toHaveLength(0);
  });
  it("stores the shopper's note as the order note and company identifiers only as billing company", async () => {
    const response = await submit("Firma s.r.o.", "PPL", {
      companyId: " 01234567 ",
      note: "  Zavolejte prosím před doručením.\nVrata jsou ze dvora.  ",
      vatId: " CZ01234567 ",
    });
    expect(response.status).toBe(200);
    const payload = await actionPayload();
    expect(payload.command.note).toBe("Zavolejte prosím před doručením.\nVrata jsou ze dvora.");
    expect(payload.command.billingCompany).toEqual({
      dic: "CZ01234567",
      ico: "01234567",
      name: "Firma s.r.o.",
    });
  });
  it.each([true, false])(
    "sends AKROS complete delivery separately from the note: %s",
    async (shipTogether) => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
      const note = "Řezání Ø 10 mm";
      const response = await submit("Firma", "PPL", { note, shipTogether });
      expect(response.status).toBe(200);
      const { command } = await actionPayload();
      expect(command).toMatchObject({ note, shipTogether });
    },
  );
  it("excludes AKROS shipping instructions in a different storefront", async () => {
    const response = await submit("Firma", "PPL", { shipTogether: false });
    expect(response.status).toBe(200);
    const { command } = await actionPayload();
    expect(command.shipTogether).toBeUndefined();
  });
  it("refuses a note longer than the order stores before placing anything", async () => {
    const response = await submit("Company", "PPL", { note: "Ž".repeat(1001) });
    expect(response.status).toBe(400);
    expect(await actions()).toHaveLength(0);
  });
  it("places a Slovak address on the Slovak market and refuses one outside the market's countries", async () => {
    marketLocale = "sk";
    const slovak = {
      city: "Bratislava",
      country: "SK",
      firstName: "Zákazník",
      lastName: "Test",
      phone: "+421905123456",
      postalCode: "811 01",
      street: "Hlavná 1",
    };
    const czech = await submit("Company", "PPL");
    expect(czech.status).toBe(400);
    expect(await actions()).toHaveLength(0);
    const response = await submit("Company", "PPL", { billing: slovak });
    expect(response.status).toBe(200);
    expect(await actionPayload()).toMatchObject({
      command: {
        billingAddress: { city: "Bratislava", country: "SK", postalCode: "811 01" },
        contact: { phone: "+421905123456" },
        deliveryAddress: { city: "Bratislava", country: "SK", postalCode: "811 01" },
      },
    });
  });
  it("places a German address on the EU market (/en) and refuses one outside the EU", async () => {
    marketLocale = "en";
    const address = {
      city: "Berlin",
      firstName: "Kundin",
      lastName: "Test",
      phone: "+4930123456",
      street: "Hauptstraße 1",
    };
    const swiss = await submit("Company", "PPL", {
      billing: { ...address, country: "CH", postalCode: "8001" },
    });
    expect(swiss.status).toBe(400);
    expect(await actions()).toHaveLength(0);
    const response = await submit("Company", "PPL", {
      billing: { ...address, country: "DE", postalCode: "10115" },
    });
    expect(response.status).toBe(200);
    expect(await actionPayload()).toMatchObject({
      command: { billingAddress: { city: "Berlin", country: "DE", postalCode: "10115" } },
    });
  });
  it("queries customer orders using only session subject, ignoring a forged query subject", async () => {
    customerOrders = { orders: [], totalOrders: 0 };
    const response = await routeRequest(
      "/api/ontos/orders?customerAccountId=attacker&order=other-order",
    );
    expect(response.status).toBe(200);
    await hasOwnerRead({
      view: {
        storefront: true,
        storefrontCustomerOrders: {
          customerAccountId: account.id,
          offset: 0,
          orderId: "other-order",
        },
      },
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("fails closed if the owner returns another customer's receipt", async () => {
    customerOrders = {
      orders: [{ customerAccountId: "attacker" }],
      totalOrders: 1,
    };
    const response = await routeRequest("/api/ontos/orders");
    expect(response.status).toBe(503);
  });
});

const askPlacement = async (id = clientRequestId) =>
  await routeRequest("/api/ontos/orders/placement", {
    body: JSON.stringify({ clientRequestId: id }),
    headers: {
      "content-type": "application/json",
      origin: network.origin,
      "x-akros-market-locale": "cs",
    },
    method: "POST",
  });
const settleCommands = async () => {
  const calls = await actions();
  return calls
    .filter((call) => isSettleCall(call.query))
    .map((call) => Option.getOrUndefined(decodeCommandObject(call.query))?.command);
};

describe("settling a sent order by its submission id", () => {
  const receipt = {
    issues: [],
    lines: [],
    orderId: "order-0001",
    orderNumber: "OBJ-2026-0022",
    outcome: "REPLAYED",
    totalMinor: 13_425,
    totalVatMinor: 2330,
  };
  const cardReceipt = (status: string) => ({
    ...receipt,
    payment: { label: "Platba kartou (demo)", method: "ONLINE_GATEWAY", priceMinor: 0, status },
  });
  it("answers a stored request today's order route refuses with the order OntOS placed for its id", async () => {
    // A request saved before a format change (no shown terms) is refused before the owner is asked...
    shownTerms = null;
    const refused = await submit();
    expect(refused.status).toBe(400);
    expect(await actions()).toHaveLength(0);
    // ...but OntOS settles its submission id: here with the order it placed.
    settlement = receipt;
    const response = await askPlacement();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      orderId: "order-0001",
      orderNumber: "OBJ-2026-0022",
      state: "placed",
    });
    // The signed-in shopper's account goes with the command: the edge admits it only for that session.
    expect(await settleCommands()).toEqual([
      { _tag: "AbandonStorefrontSubmission", clientRequestId, customerAccountId: account.id },
    ]);
  });
  it.each([
    ["PENDING", {}],
    ["CANCELLED", { status: "NEW" }],
  ] as const)(
    "issues a signed payment page for a %s card attempt on an open order",
    async (payment, order) => {
      settlement = { ...cardReceipt(payment), ...order };
      const response = await askPlacement();
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ orderId: "order-0001", state: "placed" });
      const url = new URL(body.paymentRedirectUrl, network.origin);
      expect(url.pathname).toBe("/cs/platba/mock");
      expect(verifyMockPaymentToken(url.searchParams.get("token") ?? "")).toMatchObject({
        orderId: "order-0001",
        totalMinor: 13_425,
      });
    },
  );
  it("sends an unpaid Comgate order to the confirmation that starts its payment", async () => {
    rstest.stubEnv("AKROS_COMGATE_MERCHANT", "fixture");
    rstest.stubEnv("AKROS_COMGATE_SECRET", "fixture");
    rstest.stubEnv("AKROS_COMGATE_TEST", "true");
    settlement = cardReceipt("PENDING");
    const response = await askPlacement();
    expect(await response.json()).toMatchObject({
      paymentRedirectUrl: "/cs/potvrzeni-objednavky?order=order-0001&payment=comgate",
    });
  });
  it("settles again with its own invocation: as a guest first, then signed in, and after the payment changed", async () => {
    authenticated = false;
    settlement = cardReceipt("PENDING");
    const guestAnswer = await askPlacement();
    const asGuest = await guestAnswer.json();
    expect(asGuest.paymentRedirectUrl).toBeDefined();
    authenticated = true;
    settlement = cardReceipt("PAID");
    const signedIn = await askPlacement();
    expect(signedIn.status).toBe(200);
    // The current answer, not the stored first one: the order is paid now, so no payment page.
    expect(await signedIn.json()).toEqual({
      orderId: "order-0001",
      orderNumber: "OBJ-2026-0022",
      state: "placed",
    });
    expect(await settleCommands()).toEqual([
      { _tag: "AbandonStorefrontSubmission", clientRequestId },
      { _tag: "AbandonStorefrontSubmission", clientRequestId, customerAccountId: account.id },
    ]);
    const calls = await actions();
    const keys = calls.map((call) => call.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it("gives no payment page for an order staff cancelled", async () => {
    settlement = { ...cardReceipt("PENDING"), status: "CANCELLED" };
    const cancelled = await askPlacement();
    expect(await cancelled.json()).toEqual({
      orderId: "order-0001",
      orderNumber: "OBJ-2026-0022",
      state: "placed",
    });
  });
  it("says not placed only when OntOS fenced the id", async () => {
    const response = await askPlacement();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: "not-placed" });
  });
  it("never answers not placed when OntOS cannot answer, and refuses a malformed id", async () => {
    settlement = null;
    const outage = await askPlacement();
    expect(outage.status).toBeGreaterThanOrEqual(500);
    expect(await outage.json()).not.toHaveProperty("state");
    const malformed = await askPlacement("order-0001");
    expect(malformed.status).toBe(400);
  });
});
