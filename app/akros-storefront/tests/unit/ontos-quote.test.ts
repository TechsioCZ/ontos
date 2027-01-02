import assert from "node:assert/strict";
import type { VariantRecordSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import type {
  CartSnapshotSchema,
  StorefrontOrderResultSchema,
} from "@app/merchandise-storefront-contracts/storefront-order";
import {
  CartCollectionSchema,
  PlaceStorefrontOrderPayloadSchema,
} from "@app/merchandise-storefront-contracts/storefront-order";
import { setTimeout as sleep } from "node:timers/promises";
import { OperationError } from "@ontos/storefront-runtime";
import { Predicate, Schema } from "effect";
import { combineCarts, createGuestCart } from "@/features/cart/cart-collection";
import type { CartState } from "@/features/cart/cart-state";
import type { OwnerIssue } from "@/ontos/owner-issues";
import { afterAll, beforeAll, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { CatalogProduct } from "@/ontos/catalog-types";
import { STOREFRONT_API_PREFIX } from "../support/storefront-api";
import { quantityBreakOf, quoteCart } from "@/ontos/quote";
import { isCartQuote } from "@/ontos/cart-quote";
import { readCheckoutQuote } from "@/ontos/checkout-response";
import { clearCheckedUnits } from "@/ontos/catalog-server";
import { clearSharedReads, createSharedReader } from "@/ontos/shared-read";
import { POST as quoteRoute } from "@/app/api/ontos/cart/route";
import { GET as cartsRoute } from "@/app/api/ontos/carts/route";
import {
  CUSTOMER_CART_HEADER,
  FAILED_QUOTE,
  OPENING_QUOTE_HEADER,
  encodeChoices,
} from "@/lib/opening-quote";
import { testMarket } from "../support/market-fixture";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import {
  TEST_ACCESS_TOKEN,
  ownerDouble,
  relayedCalls,
  stubStorefrontClient,
} from "../support/owner-relay";

const product = (
  variant: Partial<typeof VariantRecordSchema.Encoded>,
  constraints?: Pick<CatalogProduct, "minimumQuantity" | "packageQuantity">,
) => ({
  active: true,
  id: "p",
  minimumQuantity: 1,
  name: "Vruty",
  slug: "vruty",
  vatRate: 21,
  ...constraints,
  availability: variant.availability ?? "IN_STOCK",
  variantRecords: [
    {
      active: true,
      availability: "IN_STOCK",
      grossPriceMinor: 121,
      id: "v",
      minimumQuantity: 1,
      name: "3,5 × 16",
      priceMinor: 100,
      priceTiers: [
        { minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 },
        { minimumQuantity: 100, priceExcludingVatMinor: 95, priceMinor: 115 },
        { minimumQuantity: 500, priceExcludingVatMinor: 90, priceMinor: 109 },
      ],
      sku: "V-1",
      stockOnHand: 1000,
      ...variant,
    },
  ],
  variantSummary: { count: 1, minGrossPriceMinor: 121, stockOnHand: 1000, units: ["ks"] },
});
/** The net unit price shown next to each gross one of the fixture's tiers (net first: the order is checked on it). */
const netOf = new Map([
  [0, 0],
  [109, 90],
  [115, 95],
  [121, 100],
]);
const cart = (quantity: number, priceMinor: number) => ({
  lines: [
    {
      imageAlt: "",
      imageSrc: "",
      minimumQuantity: 1,
      name: "Vruty",
      priceExcludingVatMinor: netOf.get(priceMinor),
      priceMinor,
      productId: "p",
      quantity,
      sku: "V-1",
      slug: "vruty",
      stockCount: 1000,
      unit: "ks",
      variantId: "v",
      variantLabel: "3,5 × 16",
      vatRate: 21,
    },
  ],
  version: 3 as const,
});

const initialBrowserUrl = window.location.href;
const locales = ["cs", "sk", "en", "de"];
const seller = { resourceId: "71000000-0000-4000-8000-000000000024" };
const period = { startsAt: "2020-01-01T00:00:00.000Z" };
const markets = locales.map((locale, index) => ({
  effectivePeriod: period,
  lifecycle: "ACTIVE",
  marketCode: `AKROS-${locale.toUpperCase()}`,
  marketRef: {
    resourceId: index === 0 ? testMarket.marketId : `0b3d6c1e-2f4a-4c5b-8d6e-7f8091a2b3c${index}`,
  },
  sellingLegalEntityRef: seller,
  supportedLocales: [locale],
}));
interface QuoteCatalogFixture {
  products: (ReturnType<typeof product> & { catalogProductId?: string })[];
  revision: number;
}
interface QuoteOwnerFixture {
  storefrontOrder: Pick<
    typeof StorefrontOrderResultSchema.Encoded,
    | "outcome"
    | "paymentMinor"
    | "shippingFromMinor"
    | "shippingPriceMinor"
    | "totalMinor"
    | "totalVatMinor"
  > & {
    issues: OwnerIssue[];
    lines?: Pick<
      (typeof StorefrontOrderResultSchema.Encoded.lines)[number],
      "productId" | "variantId" | "cut"
    >[];
  };
}
const variantId = "22222222-2222-4222-8222-222222222222";
let priceGroupId: string | null = null;
let returnedMarketId: string | null = null;
/** Set: the portal refuses the session once the prices are asked for. */
let sessionRefusal: 401 | 403 | null = null;
/** Set: the full product read answers once the customer's prices were asked for (true), or gives up (false). */
let pricesAsked: PromiseWithResolvers<boolean> | null = null;
/** Set: the full product read answers once the owner was asked for its verdict (true), or gives up (false). */
let verdictAsked: PromiseWithResolvers<boolean> | null = null;
/** The customer's carts as merchandise keeps them. */
let savedCarts: typeof CartSnapshotSchema.Encoded | null = null;
/** The Catalog variants of each price question, in order. */
const priceQuestions: string[][] = [];
const decodePriceQuestion = Schema.decodeUnknownSync(
  Schema.Struct({ variants: Schema.Array(Schema.Struct({ variantId: Schema.String })) }),
);
let expectedIds = { products: ["p"], variants: ["v"] };
let catalog: QuoteCatalogFixture;
let ownerAnswer: QuoteOwnerFixture;
let network: Awaited<ReturnType<typeof serveHttp>>;
const actionPath = "/merchandise/actions/place-storefront-order";
/** The Action requests merchandise received, as the edge sent them. */
const actionSent: Request[] = [];
const actionRequests = () => actionSent;

const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
/** The diagnostic lines of the checks since the last reset. */
const stdoutWrite = rstest.spyOn(process.stdout, "write");
const reported = () =>
  stdoutWrite.mock.calls.flatMap(([written]) =>
    Predicate.isString(written) && written.startsWith('{"event":"storefront.quote"')
      ? [decodeReport(written)]
      : [],
  );

beforeAll(async () => {
  // The owners as the edge relays them: the Market catalog and merchandise.
  const owners = ownerDouble(async (owner) => {
    assert.equal(owner.authorization, `Bearer ${TEST_ACCESS_TOKEN}`);
    if (owner.path === actionPath) {
      assert.equal(owner.owner, "merchandise");
      assert.match(owner.idempotencyKey ?? "", /^sf-quote-/u);
      actionSent.push(
        new Request(`http://owner.test${owner.path}`, {
          body: JSON.stringify(owner.query),
          method: "POST",
        }),
      );
      verdictAsked?.resolve(true);
      return Response.json(ownerAnswer);
    }
    if (owner.readName === undefined) {
      throw new Error(`Unexpected path: ${owner.path}`);
    }
    // The read as JSON, as the owner parses it.
    const body = await Response.json({
      audience: owner.owner,
      query: owner.query,
      readName: owner.readName,
    }).json();
    const headers = {};
    if (body.audience === "commerce-market-catalog" && body.readName === "current-market-catalog") {
      return Response.json(
        {
          associations: markets.map((market) => ({
            channel: "B2C",
            effectivePeriod: period,
            marketRef: market.marketRef,
            sellingLegalEntityRef: seller,
            storefrontRef: { appId: "akros-storefront", tenantId: "quote-tenant" },
          })),
          markets,
        },
        { headers },
      );
    }
    assert.equal(body.audience, "merchandise");
    assert.equal(body.readName, "records");
    const query = body.query.view.storefrontCatalog;
    if (query.fields === "full") {
      assert.equal(query.pageSize, expectedIds.products.length);
      assert.deepEqual(query.productIds, expectedIds.products);
      assert.deepEqual(query.variantIds, expectedIds.variants);
      await pricesAsked?.promise;
      await verdictAsked?.promise;
    }
    return Response.json(
      {
        ...(query.mode === "categories" ? { products: [] } : catalog),
        market: { configured: true, currency: "CZK", marketId: returnedMarketId ?? query.marketId },
      },
      { headers },
    );
  });
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === `${STOREFRONT_API_PREFIX}/portal-account/catalog-page-prices`) {
      const { variants } = decodePriceQuestion(await request.json());
      priceQuestions.push(variants.map((variant) => variant.variantId));
      pricesAsked?.resolve(true);
      if (sessionRefusal !== null) {
        return Response.json({ code: "CUSTOMER_SESSION_INVALID" }, { status: sessionRefusal });
      }
      return Response.json({
        outcome: "PRICED",
        prices: variants.map((variant) => ({
          currencyCode: "CZK",
          netAmount: "1.000000000",
          outcome: "PRICE_FOUND",
          priceGroupId,
          variantId: variant.variantId,
        })),
      });
    }
    if (path === `${STOREFRONT_API_PREFIX}/merchandise/customer-carts`) {
      return Response.json(savedCarts);
    }
    if (path === "/api/ontos/cart") {
      const context = nextRequest(request.url, { headers: request.headers });
      try {
        return await context.run(() => quoteRoute(request));
      } finally {
        await context.close();
      }
    }
    if (request.method !== "POST") {
      throw new Error(`Unexpected method: ${request.method}`);
    }
    return await owners(request);
  });
  browserAt(network.origin);
  rstest.stubEnv("AKROS_TIMING_UNTIL_MS", String(Date.now() + 60_000));
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", seller.resourceId);
});

afterAll(async () => {
  await network.close();
  browserAt(initialBrowserUrl);
  rstest.restoreAllMocks();
  rstest.unstubAllEnvs();
});

beforeEach(async () => {
  await network.idle();
  clearSharedReads();
  clearCheckedUnits();
  network.requests.length = 0;
  actionSent.length = 0;
  stdoutWrite.mockClear();
  expectedIds = { products: ["p"], variants: ["v"] };
  priceGroupId = null;
  returnedMarketId = null;
  sessionRefusal = null;
  pricesAsked = null;
  verdictAsked = null;
  priceQuestions.length = 0;
  catalog = { products: [product({})], revision: 3 };
  ownerAnswer = {
    storefrontOrder: { issues: [], outcome: "VALID", totalMinor: 54_500, totalVatMinor: 9459 },
  };
});

const quoteInRequest = async (...args: Parameters<typeof quoteCart>) => {
  const context = nextRequest(`${network.origin}/api/ontos/cart`, {
    headers: { "x-akros-market-locale": "cs" },
  });
  if (priceGroupId !== null) {
    context.request.headers.set("cookie", "commerce-portal.session_token=fixture-only");
  }
  context.request.headers.set("host", new URL(network.origin).host);
  try {
    return await context.run(() => quoteCart(...args));
  } finally {
    await context.close();
    await network.idle();
  }
};

const stubErpOffers = () => {
  rstest.stubEnv(
    "ONTOS_STOREFRONT_ERP_OFFERS",
    JSON.stringify({
      [seller.resourceId]: {
        channelId: "B2C",
        currencyCode: "CZK",
        marketId: "cz",
        unitId: "55555555-5555-4555-8555-555555555555",
        unitQuantity: "1",
      },
    }),
  );
};
const linkedTo = (catalogVariantId: string) => [
  {
    ...product({ catalogVariantId }),
    catalogProductId: "11111111-1111-4111-8111-111111111111",
  },
];

describe("prices of a cart whose products were read before", () => {
  beforeEach(async () => {
    priceGroupId = "33333333-3333-4333-8333-333333333333";
    stubErpOffers();
    catalog.products = linkedTo(variantId);
    await quoteInRequest(cart(1, 121));
    priceQuestions.length = 0;
    actionSent.length = 0;
  });

  it("are asked for beside the fresh products, once and by the customer of this request", async () => {
    const asked = Promise.withResolvers<boolean>();
    pricesAsked = asked;
    // The product read waits for the price question: one after the other, it gives up.
    const giveUp = setTimeout(() => {
      asked.resolve(false);
    }, 1000);
    const quote = await quoteInRequest(cart(1, 121));
    clearTimeout(giveUp);
    expect(await asked.promise).toBe(true);
    expect(quote.canCheckout).toBe(true);
    expect(priceQuestions).toEqual([[variantId]]);
    expect(await actionSent.at(-1)?.json()).toMatchObject({
      command: { lines: [{ customerGroupPrice: { catalogVariantId: variantId, priceGroupId } }] },
    });
  });

  it("are asked for again when the fresh products name another Catalog variant", async () => {
    const relinked = "77777777-7777-4777-8777-777777777777";
    catalog.products = linkedTo(relinked);
    await quoteInRequest(cart(1, 121));
    expect(priceQuestions).toEqual([[variantId], [relinked]]);
    expect(await actionSent.at(-1)?.json()).toMatchObject({
      command: { lines: [{ customerGroupPrice: { catalogVariantId: relinked } }] },
    });
  });

  it("are never asked for a guest", async () => {
    priceGroupId = null;
    await quoteInRequest(cart(1, 121));
    expect(priceQuestions).toEqual([]);
    const sent = await actionSent.at(-1)?.json();
    expect(sent.command.lines[0]).not.toHaveProperty("customerGroupPrice");
  });
});

const readVisited = createSharedReader<number>();
const visit = async (load: () => Promise<number>) => await readVisited("visited", 60_000, load);
const unitPrices = async () =>
  await Promise.all(
    actionSent.map(async (sent) => {
      const { command } = await sent.json();
      return command.lines[0].expectedUnitPriceMinor;
    }),
  );

/** An answer the check cannot take for a verdict. */
const unreadable = (): QuoteOwnerFixture => ({
  storefrontOrder: { ...ownerAnswer.storefrontOrder, shippingPriceMinor: -1 },
});

// The owner's own totals for 1 × 100 net: at the ending rate of 21 % and at the starting one of 12 %.
const totalAt = (totalVatMinor: number): QuoteOwnerFixture => ({
  storefrontOrder: {
    ...ownerAnswer.storefrontOrder,
    totalMinor: 100 + totalVatMinor,
    totalVatMinor,
  },
});

describe("the verdict on a cart whose products were read before", () => {
  beforeEach(async () => {
    await quoteInRequest(cart(1, 121));
    // Nothing was read before this first check.
    expect(reported()).toMatchObject([
      { decision: "fresh", ownerCalls: 1, speculation: "products-unknown" },
    ]);
    actionSent.length = 0;
    stdoutWrite.mockClear();
  });

  it("is asked for beside the fresh products of an unchanged cart, once", async () => {
    const asked = Promise.withResolvers<boolean>();
    verdictAsked = asked;
    // The product read waits for the question to the owner: one after the other, it gives up.
    const giveUp = setTimeout(() => {
      asked.resolve(false);
    }, 1000);
    const quote = await quoteInRequest(cart(1, 121));
    clearTimeout(giveUp);
    expect(await asked.promise).toBe(true);
    expect(quote).toMatchObject({ canCheckout: true, totals: { totalMinor: 54_500 } });
    expect(actionSent).toHaveLength(1);
    // The whole diagnostic: a new field must not carry the cart, its prices or an id.
    expect(reported()).toEqual([
      {
        audience: "guest",
        decision: "reused",
        earlyAnswer: "answered",
        earlyAskedAtMs: expect.any(Number),
        earlyOwnerMs: expect.any(Number),
        event: "storefront.quote",
        outcome: "completed",
        ownerCalls: 1,
        productsMs: expect.any(Number),
        speculation: "asked",
        totalMs: expect.any(Number),
        traceId: null,
        verdictWaitMs: expect.any(Number),
      },
    ]);
  });

  it("fails the check when the one verdict it can use fails", async () => {
    ownerAnswer = unreadable();
    await expect(quoteInRequest(cart(1, 121))).rejects.toThrow("no verdict");
    expect(actionSent).toHaveLength(1);
    expect(reported()).toMatchObject([
      { decision: "reused", earlyAnswer: "failed", outcome: "failed", ownerCalls: 1 },
    ]);
  });

  it("is asked for again when the early one failed and the fresh products ask something else", async () => {
    const asked = Promise.withResolvers<boolean>();
    verdictAsked = asked;
    const good = ownerAnswer;
    ownerAnswer = unreadable();
    const recover = async () => {
      await asked.promise;
      catalog = { ...catalog, revision: 4 };
      ownerAnswer = good;
    };
    const [quote] = await Promise.all([quoteInRequest(cart(1, 121)), recover()]);
    expect(actionSent).toHaveLength(2);
    expect(quote).toMatchObject({ canCheckout: true, totals: { totalMinor: 54_500 } });
    expect(reported()).toMatchObject([
      { decision: "corrected", mismatch: ["revision"], outcome: "completed", ownerCalls: 2 },
    ]);
  });

  it("leaves the shared catalog reads in place, however many carts are checked", async () => {
    await visit(async () => 1);
    for (let line = 0; line < 201; line += 1) {
      const variant = `v-${line}`;
      expectedIds = { products: ["p"], variants: [variant] };
      catalog.products = [product({ id: variant })];
      const held = cart(1, 121);
      // oxlint-disable-next-line no-await-in-loop -- One cart after another, as 201 shoppers.
      await quoteInRequest({
        ...held,
        lines: held.lines.map((entry) => ({ ...entry, variantId: variant })),
      });
    }
    expect(await visit(async () => 2)).toBe(1);
  }, 30_000);

  it("is never taken when the fresh products say another price", async () => {
    catalog.products = [
      product({
        grossPriceMinor: 109,
        priceMinor: 90,
        priceTiers: [{ minimumQuantity: 1, priceExcludingVatMinor: 90, priceMinor: 109 }],
      }),
    ];
    const quote = await quoteInRequest(cart(1, 121));
    expect(quote).toMatchObject({
      canCheckout: true,
      cart: { lines: [{ priceExcludingVatMinor: 90, priceMinor: 109 }] },
      priceChanged: true,
    });
    expect(reported()).toMatchObject([
      { decision: "corrected", mismatch: ["price"], outcome: "completed", ownerCalls: 2 },
    ]);
  });

  it("is not used when the fresh products no longer have the line", async () => {
    catalog.products = [product({ id: "another" })];
    const quote = await quoteInRequest(cart(1, 121));
    expect(quote).toMatchObject({ canCheckout: false, totals: null });
    expect(reported()).toMatchObject([
      { decision: "products-refused", ownerCalls: 1, speculation: "asked" },
    ]);
  });

  it("is asked for again when the fresh products charge the quantity at another price", async () => {
    catalog.products = [
      product({
        priceTiers: [
          { minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 },
          { minimumQuantity: 100, priceExcludingVatMinor: 90, priceMinor: 109 },
        ],
      }),
    ];
    const quote = await quoteInRequest(cart(100, 121));
    expect(quote.canCheckout).toBe(true);
    expect(await unitPrices()).toEqual([95, 90]);
    expect(reported()).toMatchObject([
      { decision: "corrected", mismatch: ["price"], ownerCalls: 2 },
    ]);
  });

  it("is asked for again when only the VAT rate changed", async () => {
    catalog = { products: [{ ...product({}), vatRate: 12 }], revision: 3 };
    await quoteInRequest(cart(1, 121));
    expect(actionSent).toHaveLength(2);
    expect(reported()).toMatchObject([
      { decision: "corrected", mismatch: ["vatRate"], ownerCalls: 2 },
    ]);
  });

  it("is asked for again when a VAT rate starts after it and before the product read", async () => {
    ownerAnswer = totalAt(21);
    const asked = Promise.withResolvers<boolean>();
    verdictAsked = asked;
    const startRate = async () => {
      await asked.promise;
      catalog = { products: [{ ...product({}), vatRate: 12 }], revision: 3 };
      ownerAnswer = totalAt(12);
    };
    const [quote] = await Promise.all([quoteInRequest(cart(1, 121)), startRate()]);
    expect(actionSent).toHaveLength(2);
    expect(quote.totals).toMatchObject({ totalMinor: 112, totalVatMinor: 12 });
  });

  it("carries the newer total when a VAT rate starts after the product read and before it", async () => {
    // The products still name the ending rate; the owner computes at the starting one, as the order will.
    ownerAnswer = totalAt(12);
    const quote = await quoteInRequest(cart(1, 121));
    expect(actionSent).toHaveLength(1);
    expect(quote.totals).toMatchObject({ totalMinor: 112, totalVatMinor: 12 });
  });

  it("is asked for again when only a shipping price changed, which the products do not name", async () => {
    catalog = { ...catalog, revision: 4 };
    await quoteInRequest(cart(1, 121));
    expect(actionSent).toHaveLength(2);
    expect(reported()).toMatchObject([
      { decision: "corrected", mismatch: ["revision"], ownerCalls: 2 },
    ]);
  });

  it("waits for the customer's price on a line that had one", async () => {
    const held = cart(1, 121);
    await quoteInRequest({
      ...held,
      lines: held.lines.map((line) => ({ ...line, yourPrice: true })),
    });
    expect(actionSent).toHaveLength(1);
    expect(reported()).toMatchObject([
      { decision: "fresh", ownerCalls: 1, speculation: "customer-price" },
    ]);
  });

  it("is not asked for early about a cart the known products refuse", async () => {
    const held = cart(1, 121);
    // No published price: only the fresh products say the current one.
    await quoteInRequest({
      ...held,
      lines: held.lines.map((line) => ({ ...line, priceExcludingVatMinor: 101 })),
    });
    expect(actionSent).toHaveLength(1);
    expect(reported()).toMatchObject([
      { decision: "fresh", ownerCalls: 1, speculation: "products-refused" },
    ]);
  });
});

const cartsContext = (choices?: Parameters<typeof encodeChoices>[0], signal?: AbortSignal) => {
  const context = nextRequest(`${network.origin}/api/ontos/carts`, {
    headers: {
      "x-akros-market-locale": "cs",
      ...(choices !== undefined && { [OPENING_QUOTE_HEADER]: encodeChoices(choices) }),
    },
    ...(signal !== undefined && { signal }),
  });
  context.request.headers.set("cookie", "commerce-portal.session_token=fixture-only");
  context.request.headers.set("host", new URL(network.origin).host);
  return context;
};

/** The lines of the answer. */
const readCarts = async (choices?: Parameters<typeof encodeChoices>[0]) => {
  const context = cartsContext(choices);
  try {
    return await context.run(async () => {
      const response = await cartsRoute(context.request);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      return text.trimEnd().split("\n");
    });
  } finally {
    await context.close();
    await network.idle();
  }
};

/** Opens the page's request, ends its operation once the carts arrived and answers what followed them. */
const endAfterCarts = async (kind: "cancelled" | "deadline") => {
  const held = Promise.withResolvers<boolean>();
  verdictAsked = held;
  const ending = new AbortController();
  const context = cartsContext({}, ending.signal);
  try {
    return await context.run(async () => {
      const { body } = await cartsRoute(context.request);
      assert.ok(body !== null);
      const reader = body.getReader();
      await reader.read();
      ending.abort(new OperationError(kind));
      const read = async () => {
        const { done, value } = await reader.read();
        return done ? "closed" : new TextDecoder().decode(value);
      };
      const second = await Promise.race([read(), sleep(300, "silent")]);
      return second === "silent"
        ? [second]
        : [second, await Promise.race([read(), sleep(300, "silent")])];
    });
  } finally {
    held.resolve(false);
    await context.close();
    await network.idle();
  }
};

describe("the one request of a cart page", () => {
  beforeEach(() => {
    savedCarts = {
      collection: {
        activeCartId: "site",
        carts: [
          { cart: { lines: [], version: 3 }, id: "default", name: "Košík" },
          { cart: cart(1, 121), id: "site", name: "Stavba" },
        ],
      },
      customerAccountId: "customer",
      marketId: testMarket.marketId,
      revision: 4,
    };
  });

  it("brings the carts and the owner's verdict on the active one for its chosen delivery", async () => {
    const [snapshot = "", quote = "", ...rest] = await readCarts({
      default: { deliveryId: "GLS", paymentMethodId: "" },
      site: { deliveryId: "PPL", paymentMethodId: "CASH_ON_DELIVERY" },
    });
    expect(rest).toEqual([]);
    expect(JSON.parse(snapshot)).toMatchObject({ customerAccountId: "customer", revision: 4 });
    expect(isCartQuote(JSON.parse(quote))).toBe(true);
    expect(await actionSent[0]?.json()).toMatchObject({
      command: { dryRun: true, paymentMethod: "CASH_ON_DELIVERY", shippingMethod: "PPL" },
    });
    expect(actionSent).toHaveLength(1);
  });

  it.each([401, 403] as const)(
    "never totals a customer's cart at a guest's prices once the session is refused (%i)",
    async (status: 401 | 403) => {
      stubErpOffers();
      catalog.products = linkedTo(variantId);
      sessionRefusal = status;
      const [snapshot = "", quote = ""] = await readCarts({});
      expect(JSON.parse(snapshot)).toMatchObject({ customerAccountId: "customer" });
      expect(JSON.parse(quote)).toEqual(FAILED_QUOTE);
      expect(priceQuestions).toEqual([[variantId]]);
    },
  );

  it.each([
    { customer: true, status: 401 },
    { customer: false, status: 200 },
  ])(
    "answers a check with a refused session $status when the page shows a customer: $customer",
    async ({ customer, status }: { customer: boolean; status: number }) => {
      stubErpOffers();
      catalog.products = linkedTo(variantId);
      // An unfinished registration is quoted as a guest; the customer's page has to learn that the session ended.
      sessionRefusal = 403;
      const context = nextRequest(`${network.origin}/api/ontos/cart`, {
        body: JSON.stringify({ cart: cart(1, 121) }),
        headers: { "content-type": "application/json", "x-akros-market-locale": "cs" },
        method: "POST",
      });
      const { headers } = context.request;
      headers.set("cookie", "commerce-portal.session_token=fixture-only");
      headers.set("host", new URL(network.origin).host);
      headers.set("origin", network.origin);
      if (customer) {
        headers.set(CUSTOMER_CART_HEADER, "1");
      }
      const response = await context.run(() => quoteRoute(context.request));
      await context.close();
      await network.idle();
      expect(response.status).toBe(status);
      expect(actionSent).toHaveLength(customer ? 0 : 1);
    },
  );

  it("verifies nothing when the page did not ask or the active cart is empty", async () => {
    expect(await readCarts()).toHaveLength(1);
    savedCarts = { customerAccountId: "customer", marketId: testMarket.marketId, revision: 0 };
    expect(await readCarts({})).toHaveLength(1);
    expect(actionSent).toHaveLength(0);
  });

  it("names a verdict that outlasted the request's time and ends the answer", async () => {
    const [verdict = "", end] = await endAfterCarts("deadline");
    expect(JSON.parse(verdict)).toEqual(FAILED_QUOTE);
    expect(end).toBe("closed");
  });

  it("says nothing more to a shopper who left", async () => {
    expect(await endAfterCarts("cancelled")).toEqual(["silent"]);
  });

  it("names a verdict that could not be reached instead of a total", async () => {
    returnedMarketId = "0b3d6c1e-2f4a-4c5b-8d6e-7f8091a2b3c9";
    const [, quote = ""] = await readCarts({});
    expect(JSON.parse(quote)).toEqual(FAILED_QUOTE);
    expect(actionSent).toHaveLength(0);
  });
});

describe("server cart quote", () => {
  it("requires confirmation when the verified group changes at the same net and gross", async () => {
    priceGroupId = "33333333-3333-4333-8333-333333333333";
    rstest.stubEnv(
      "ONTOS_STOREFRONT_ERP_OFFERS",
      JSON.stringify({
        [seller.resourceId]: {
          channelId: "B2C",
          currencyCode: "CZK",
          marketId: "cz",
          unitId: "55555555-5555-4555-8555-555555555555",
          unitQuantity: "1",
        },
      }),
    );
    catalog.products = [
      {
        ...product({ catalogVariantId: variantId }),
        catalogProductId: "11111111-1111-4111-8111-111111111111",
      },
    ];
    const first = await quoteInRequest(cart(1, 121));
    expect(first.canCheckout).toBe(true);
    expect(JSON.stringify(first)).not.toContain(priceGroupId);
    priceGroupId = "44444444-4444-4444-8444-444444444444";
    const changed = await quoteInRequest(first.cart);
    // Another group at the same amounts: only the internal stamp moved.
    expect(changed.cart.lines[0].priceGroupStamp).not.toBe(first.cart.lines[0].priceGroupStamp);
    expect(changed.priceChanged).toBe(false);
    expect(changed.canCheckout).toBe(true);
    expect(JSON.stringify(changed)).not.toContain(priceGroupId);
    expect(actionSent).toHaveLength(2);
    expect(await actionSent.at(-1)?.json()).toMatchObject({
      command: { dryRun: true, lines: [{ customerGroupPrice: { priceGroupId } }] },
    });
  });

  it("returns the owner's breakdown and reports a changed cutting charge with its current total", async () => {
    const cut = { cutLengthMm: 1000, pieceCount: 2 };
    const cutQuote = {
      ...cut,
      bars: 1,
      cutCount: 2,
      cuttingGrossMinor: 2420,
      cuttingVatMinor: 420,
      kerfMm: 3,
      productionLengthMm: 6000,
    };
    catalog = {
      products: [product({ orderQuantityMode: "MINIMUM_MULTIPLE", packageQuantity: 6, unit: "m" })],
      revision: 3,
    };
    ownerAnswer = {
      storefrontOrder: {
        issues: [],
        lines: [{ cut: cutQuote, productId: "p", variantId: "v" }],
        outcome: "VALID",
        totalMinor: 2662,
        totalVatMinor: 462,
      },
    };
    const initial = cart(2, 121);
    const line = { ...initial.lines[0], cut, unit: "m" };
    const preview = await quoteInRequest({ ...initial, lines: [line] });
    expect(preview).toMatchObject({ canCheckout: true, cart: { lines: [{ cut, cutQuote }] } });
    const sent = await actionRequests()[0]?.clone().json();
    expect(sent.command.lines[0]).toMatchObject({ cut, quantity: 2 });
    expect(sent.command.lines[0]).not.toHaveProperty("expectedCutGrossMinor");
    const changed = await quoteInRequest({
      ...initial,
      lines: [{ ...line, cutQuote: { ...cutQuote, cuttingGrossMinor: 2000 } }],
    });
    expect(changed).toMatchObject({
      canCheckout: true,
      cart: { lines: [{ cutQuote }] },
      priceChanged: true,
      totals: { totalMinor: 2662 },
    });
  });

  it("keeps an owner packaging rejection visible after valid piece-step validation", async () => {
    catalog = {
      products: [
        product({
          minimumQuantity: 10,
          orderQuantityMode: "MINIMUM_MULTIPLE",
          packageQuantity: 200,
          priceTiers: [],
        }),
      ],
      revision: 3,
    };
    ownerAnswer = {
      storefrontOrder: {
        issues: [{ code: "PACKAGE_QUANTITY", productId: "p", variantId: "v" }],
        outcome: "REJECTED",
      },
    };
    const quote = await quoteInRequest(cart(20, 121));
    expect(quote.canCheckout).toBe(false);
    expect(quote.lineIssues[0]?.code).toBe("PACKAGE_QUANTITY");
    expect(actionRequests()).toHaveLength(1);
  });
  it.each([10, 20, 40, 50, 60, 80, 200, 280])(
    "sends %s valid piece units to the owner independently of a supplier box of 200",
    async (quantity: number) => {
      catalog = {
        products: [
          product({
            minimumQuantity: 10,
            orderQuantityMode: "MINIMUM_MULTIPLE",
            packageQuantity: 200,
            priceTiers: [],
            stockOnHand: 280,
          }),
        ],
        revision: 3,
      };
      const quote = await quoteInRequest(cart(quantity, 121));
      expect(quote.canCheckout).toBe(true);
      expect(quote.lineIssues).toEqual([]);
      expect(quote.cart.lines[0]).toMatchObject({
        minimumQuantity: 10,
        quantity,
        quantityStep: 10,
      });
      expect(actionRequests()).toHaveLength(1);
      const payload = await actionRequests()[0].json();
      expect(payload.command.lines[0].quantity).toBe(quantity);
    },
  );
  it.each([
    [15, "PACKAGE_QUANTITY"],
    [290, "INSUFFICIENT_STOCK"],
  ])(
    "rejects %s units for a configured selling multiple",
    async (quantity: number | string, code: number | string) => {
      catalog = {
        products: [
          product({
            minimumQuantity: 10,
            orderQuantityMode: "MINIMUM_MULTIPLE",
            packageQuantity: 200,
            priceTiers: [],
            stockOnHand: 280,
          }),
        ],
        revision: 3,
      };
      const quote = await quoteInRequest(cart(Number(quantity), 121));
      expect(quote.canCheckout).toBe(false);
      expect(quote.lineIssues).toContainEqual(expect.objectContaining({ code }));
      expect(actionRequests()).toHaveLength(0);
    },
  );
  it("takes the selected offer from the one fresh product read after resolving the directory", async () => {
    const quote = await quoteInRequest(cart(5, 121));
    expect(quote.canCheckout).toBe(true);
    const relayedReads = await relayedCalls(
      network.requests,
      (owner) => owner.readName !== undefined,
    );
    const reads = await Promise.all(
      relayedReads.map((owner) =>
        Response.json({ audience: owner.owner, query: owner.query }).json(),
      ),
    );
    expect(reads.filter((read) => read.audience === "commerce-market-catalog")).toHaveLength(1);
    expect(
      reads
        .filter((read) => read.audience === "merchandise")
        .map((read) => read.query.view.storefrontCatalog),
    ).toEqual([
      {
        fields: "full",
        includeCategories: false,
        marketId: testMarket.marketId,
        pageSize: 1,
        productIds: ["p"],
        storefrontAppId: "akros-storefront",
        variantIds: ["v"],
      },
    ]);
  });
  it("refuses another market's product snapshot before quoting or making any dry run", async () => {
    returnedMarketId = "0b3d6c1e-2f4a-4c5b-8d6e-7f8091a2b3c1";
    await expect(quoteInRequest(cart(5, 121))).rejects.toMatchObject({
      code: "market_offer_malformed",
    });
    expect(actionRequests()).toHaveLength(0);
  });
  it("quotes an unpackaged variant without inheriting its parent's package constraint", async () => {
    catalog = {
      products: [
        product(
          { minimumQuantity: 1, stockOnHand: 5 },
          { minimumQuantity: 10, packageQuantity: 10 },
        ),
      ],
      revision: 3,
    };
    const quote = await quoteInRequest(cart(5, 121));
    expect(quote.canCheckout).toBe(true);
    expect(quote.lineIssues).toEqual([]);
    expect(quote.cart.lines[0]).toMatchObject({
      minimumQuantity: 1,
      quantity: 5,
      quantityStep: 1,
    });
    expect(actionRequests()).toHaveLength(1);
  });
  it("rejects off-step quantities even when no package is configured", async () => {
    catalog = {
      products: [
        product({ minimumQuantity: 10, orderQuantityMode: "MINIMUM_MULTIPLE", stockOnHand: 15 }),
      ],
      revision: 3,
    };
    const quote = await quoteInRequest(cart(15, 121));
    expect(quote.canCheckout).toBe(false);
    expect(quote.lineIssues).toContainEqual(expect.objectContaining({ code: "PACKAGE_QUANTITY" }));
    expect(actionRequests()).toHaveLength(0);
    expect(quote.cart.lines[0]).toMatchObject({
      minimumQuantity: 10,
      quantity: 15,
      quantityStep: 10,
    });
  });
  it.each([0, 80, 100, 400])(
    "quotes all 500 AKROS pieces against %s on hand at the 500 tier",
    async (stockOnHand) => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
      try {
        catalog = {
          products: [
            product({
              availability: stockOnHand < 100 ? "OUT_OF_STOCK" : "IN_STOCK",
              minimumQuantity: 100,
              stockOnHand,
            }),
          ],
          revision: 3,
        };
        const quote = await quoteInRequest(cart(500, 121));
        expect(quote.canCheckout).toBe(true);
        expect(quote.cart.lines[0]).toMatchObject({
          priceExcludingVatMinor: 90,
          quantity: 500,
          stockCount: stockOnHand,
        });
        const payload = await actionRequests()[0].json();
        expect(payload.command.lines[0]).toMatchObject({
          expectedUnitPriceMinor: 90,
          quantity: 500,
        });
      } finally {
        rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
      }
    },
  );

  it("retains priced lines and totals when only the order minimum blocks checkout", async () => {
    ownerAnswer = {
      storefrontOrder: {
        issues: [{ code: "MINIMUM_QUANTITY" }],
        outcome: "REJECTED",
        totalMinor: 5445,
        totalVatMinor: 945,
      },
    };
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    const quote = await quoteInRequest(cart(45, 121)).finally(() => {
      rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    });
    expect(quote).toMatchObject({
      belowMinimum: true,
      canCheckout: false,
      lineIssues: [],
      totals: { netMinor: 4500, totalMinor: 5445 },
    });
    expect(quote.issues[0]).toMatch(/50.*bez DPH/u);
  });

  it("blocks an item whose owner availability is UNKNOWN, naming the variant, without asking OntOS to order", async () => {
    catalog = { products: [product({ availability: "UNKNOWN" })], revision: 3 };
    const quote = await quoteInRequest(cart(10, 121));
    expect(quote.canCheckout).toBe(false);
    expect(quote.lineIssues).toEqual([
      expect.objectContaining({ code: "AVAILABILITY_UNKNOWN", productId: "p", variantId: "v" }),
    ]);
    expect(actionRequests()).toEqual([]);
  });

  it("blocks an unpriced item", async () => {
    catalog = { products: [product({ grossPriceMinor: 0, priceMinor: 0 })], revision: 3 };
    const quote = await quoteInRequest(cart(10, 0));
    expect(quote.canCheckout).toBe(false);
    expect(quote.lineIssues[0]?.code).toBe("PRICE_UNAVAILABLE");
  });

  it("applies the owner quantity tier and returns OntOS dry-run totals (no browser VAT)", async () => {
    catalog = { products: [product({})], revision: 3 };
    const quote = await quoteInRequest(cart(500, 109), "PPL");
    expect(quote.priceChanged).toBe(false);
    expect(quote.cart.lines[0]).toMatchObject({
      priceExcludingVatMinor: 90,
      priceMinor: 109,
      quantityPriceFrom: 500,
    });
    expect(quote.canCheckout).toBe(true);
    expect(quote.totals).toEqual({
      netMinor: 45_041,
      paymentMinor: 0,
      shippingMinor: 0,
      totalMinor: 54_500,
      totalVatMinor: 9459,
    });
    const [actionRequest] = actionRequests();
    expect(actionRequest).toBeDefined();
    // The narrow storefront-order HTTP path, never apply-command.
    expect(new URL(actionRequest.url).pathname).toBe(actionPath);
    const payload = await actionRequest.json();
    expect(payload).toMatchObject({
      command: { _tag: "PlaceStorefrontOrder", dryRun: true, shippingMethod: "PPL" },
      expectedRevision: 3,
    });
  });

  it("moves a line whose quantity reached a break to that break without calling it a price change", async () => {
    catalog = { products: [product({})], revision: 3 };
    // The line kept its base price when the shopper raised the quantity in the cart.
    const quote = await quoteInRequest(cart(500, 121), "PPL");
    expect(quote.priceChanged).toBe(false);
    expect(quote.canCheckout).toBe(true);
    expect(quote.cart.lines[0]).toMatchObject({
      priceExcludingVatMinor: 90,
      priceMinor: 109,
      quantityPriceFrom: 500,
    });
    // OntOS checks the line at the break price it is charged, never the stale one.
    const payload = await actionRequests()[0]?.json();
    expect(payload.command.lines[0]).toMatchObject({ expectedUnitPriceMinor: 90, quantity: 500 });
  });

  it("totals the current price when the catalog no longer publishes the held one, in one owner check", async () => {
    catalog = {
      products: [
        product({
          grossPriceMinor: 133,
          priceMinor: 110,
          priceTiers: [
            { minimumQuantity: 1, priceExcludingVatMinor: 110, priceMinor: 133 },
            { minimumQuantity: 500, priceExcludingVatMinor: 99, priceMinor: 120 },
          ],
        }),
      ],
      revision: 3,
    };
    const quote = await quoteInRequest(cart(500, 121));
    expect(quote.priceChanged).toBe(true);
    expect(quote.canCheckout).toBe(true);
    expect(quote.cart.lines[0]).toMatchObject({ priceExcludingVatMinor: 99, priceMinor: 120 });
    expect(actionRequests()).toHaveLength(1);
    const payload = await actionRequests()[0]?.json();
    expect(payload.command.lines[0]).toMatchObject({ expectedUnitPriceMinor: 99, quantity: 500 });
  });

  it("keeps the cart blocked when OntOS itself rejects a line", async () => {
    catalog = { products: [product({})], revision: 3 };
    ownerAnswer = {
      storefrontOrder: {
        issues: [
          {
            code: "AVAILABILITY_UNKNOWN",
            message: "Vruty (3,5 × 16): dostupnost nelze ověřit, objednávku proto nelze dokončit.",
            productId: "p",
            variantId: "v",
          },
        ],
        outcome: "REJECTED",
      },
    };
    const quote = await quoteInRequest(cart(10, 121));
    expect(quote.canCheckout).toBe(false);
    expect(quote.totals).toBeNull();
    expect(quote.lineIssues[0]?.code).toBe("AVAILABILITY_UNKNOWN");
  });
  it("refuses a shipping method the shop does not offer, as the owner's dry run answers it", async () => {
    catalog = { products: [product({})], revision: 3 };
    ownerAnswer = {
      storefrontOrder: {
        issues: [
          {
            code: "SHIPPING_UNAVAILABLE",
            message: "Zvolený způsob dopravy není k dispozici. Vyberte prosím jiný.",
          },
        ],
        outcome: "REJECTED",
      },
    };
    const quote = await quoteInRequest(cart(10, 121), "CESKA_POSTA");
    const [actionRequest] = actionRequests();
    expect(await actionRequest.json()).toMatchObject({
      command: { _tag: "PlaceStorefrontOrder", dryRun: true, shippingMethod: "CESKA_POSTA" },
    });
    expect(quote.canCheckout).toBe(false);
    expect(quote.totals).toBeNull();
    expect(quote.issues).toHaveLength(1);
  });

  it("asks the owner for the request's market and keeps a not-offered line blocked", async () => {
    catalog = { products: [product({})], revision: 3 };
    ownerAnswer = {
      storefrontOrder: {
        issues: [
          {
            code: "NOT_OFFERED_IN_MARKET",
            message: "Vruty (3,5 × 16) není v nabídce tohoto trhu.",
            productId: "p",
            variantId: "v",
          },
        ],
        outcome: "REJECTED",
      },
    };
    const quote = await quoteInRequest(cart(10, 121));
    const [actionRequest] = actionRequests();
    expect(actionRequest).toBeDefined();
    expect(await actionRequest.json()).toMatchObject({
      command: { dryRun: true, marketId: testMarket.marketId },
    });
    expect(quote.canCheckout).toBe(false);
    expect(quote.lineIssues[0]?.code).toBe("NOT_OFFERED_IN_MARKET");
  });
});

const requestQuote = (
  cartState: CartState,
  locale?: string,
  selection?: { deliveryId: string; paymentMethodId: string },
) => {
  const headers = new Headers({ "content-type": "application/json" });
  if (locale !== undefined) {
    headers.set("x-akros-market-locale", locale);
  }
  return fetch(`${network.origin}/api/ontos/cart`, {
    body: JSON.stringify({ cart: cartState, ...selection }),
    headers,
    method: "POST",
  });
};

const importedCart = (size: number): CartState => ({
  lines: Array.from({ length: size }, (_, i) => ({
    ...cart(1, 121).lines[0],
    productId: `p${i}`,
    sku: `SKU-${i}`,
    variantId: `v${i}`,
  })),
  version: 3,
});

describe("cart quote route across markets", () => {
  it("DOP-14 keeps the owner's TOPTRANS estimate separate from the goods total above free shipping", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    try {
      catalog.products = [product({ stockOnHand: 5000 })];
      ownerAnswer.storefrontOrder = {
        issues: [],
        outcome: "VALID",
        paymentMinor: 0,
        shippingFromMinor: 24_000,
        shippingPriceMinor: 0,
        totalMinor: 544_500,
        totalVatMinor: 94_500,
      };
      const response = await requestQuote(cart(5000, 109), "cs", {
        deliveryId: "TOPTRANS",
        paymentMethodId: "CASH_ON_DELIVERY",
      });
      expect(response.status).toBe(200);
      const quote = await readCheckoutQuote(response);
      expect(isCartQuote(quote)).toBe(true);
      expect(quote).toMatchObject({
        canCheckout: true,
        totals: {
          netMinor: 450_000,
          paymentMinor: 0,
          shippingFromMinor: 24_000,
          shippingMinor: 0,
          totalMinor: 544_500,
          totalVatMinor: 94_500,
        },
      });
      expect(await actionRequests()[0].json()).toMatchObject({
        command: { dryRun: true, paymentMethod: "CASH_ON_DELIVERY", shippingMethod: "TOPTRANS" },
      });
    } finally {
      rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    }
  });

  it.each([
    { shippingPriceMinor: 0 },
    { shippingFromMinor: 0, shippingPriceMinor: 0 },
    { shippingFromMinor: 24_000, shippingPriceMinor: 36_000 },
    { paymentMinor: 4000, shippingFromMinor: 24_000, shippingPriceMinor: 0 },
  ])("never quotes free or double-charged AKROS TOPTRANS for %j", async (freight) => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    try {
      ownerAnswer.storefrontOrder = { ...ownerAnswer.storefrontOrder, ...freight };
      const response = await requestQuote(cart(500, 109), "cs", {
        deliveryId: "TOPTRANS",
        paymentMethodId: "CASH_ON_DELIVERY",
      });
      expect(response.status).toBe(503);
    } finally {
      rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    }
  });

  it("retains the other storefront's fixed TOPTRANS price without an estimate", async () => {
    ownerAnswer.storefrontOrder = {
      issues: [],
      outcome: "VALID",
      shippingPriceMinor: 59_000,
      totalMinor: 113_450,
      totalVatMinor: 19_690,
    };
    const quote = await quoteInRequest(cart(500, 109), "TOPTRANS");
    expect(quote).toMatchObject({
      canCheckout: true,
      totals: { shippingMinor: 59_000, totalMinor: 113_450 },
    });
    expect(quote.totals).not.toHaveProperty("shippingFromMinor");
  });

  it("CSV-06 keeps all 95 distinct imports through the quote, owner order and saved cart", async () => {
    const imported = importedCart(95);
    expectedIds = {
      products: imported.lines.map((line) => line.productId),
      variants: imported.lines.flatMap((line) => line.variantId ?? []),
    };
    catalog.products = imported.lines.map(({ productId, sku, variantId: id }) => ({
      ...product({ id, sku }),
      id: productId,
      slug: productId,
    }));
    ownerAnswer = {
      storefrontOrder: { issues: [], outcome: "VALID", totalMinor: 11_495, totalVatMinor: 1995 },
    };
    const response = await requestQuote(imported, "cs");
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ canCheckout: true, totals: { totalMinor: 11_495 } });
    expect(result.cart.lines).toHaveLength(95);
    expect(actionRequests()).toHaveLength(1);
    const body = await actionRequests()[0].json();
    expect(body.command.lines).toHaveLength(95);
    expect(Schema.is(Schema.toEncoded(PlaceStorefrontOrderPayloadSchema))(body)).toBe(true);
    expect(
      Schema.is(Schema.toEncoded(CartCollectionSchema))(createGuestCart(result.cart, "Import")),
    ).toBe(true);
    expect(combineCarts({ lines: [], version: 3 }, imported.lines)?.lines).toHaveLength(95);
  });

  it("keeps full 200-line carts bounded and refuses overflowing moves atomically", async () => {
    const full = importedCart(200);
    const overflow = importedCart(201);
    const accepts = Schema.is(Schema.toEncoded(CartCollectionSchema));
    expect(accepts(createGuestCart(full, "Import"))).toBe(true);
    expect(accepts(createGuestCart(overflow, "Import"))).toBe(false);
    expect(combineCarts(full, overflow.lines.slice(200))).toBeNull();
    expect(full.lines).toHaveLength(200);
    const response = await requestQuote(overflow);
    expect(response.status).toBe(400);
    await network.idle();
    expect(network.requests).toHaveLength(1);
  });

  it.each(["cs", "sk", "en", "de"])(
    "blocks unknown availability before submission in %s",
    async (locale) => {
      catalog = { products: [product({ availability: "UNKNOWN" })], revision: 3 };
      const response = await requestQuote(cart(10, 121), locale);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        canCheckout: false,
        lineIssues: [{ code: "AVAILABILITY_UNKNOWN", productId: "p", variantId: "v" }],
        totals: null,
      });
      expect(actionRequests()).toHaveLength(0);
    },
  );
  it.each([undefined, "sk", "en"])(
    "rejects empty carts before any owner read in %s",
    async (locale) => {
      const response = await requestQuote({ lines: [], version: 3 }, locale);
      expect(response.status).toBe(400);
      await network.idle();
      expect(network.requests).toHaveLength(1);
    },
  );
  it.each(["sk", "en", "cs"])("blocks an off-step cart in %s", async (locale) => {
    catalog = {
      products: [
        product({
          minimumQuantity: 50,
          orderQuantityMode: "MINIMUM_MULTIPLE",
          packageQuantity: 200,
        }),
      ],
      revision: 3,
    };
    const response = await requestQuote(cart(10, 121), locale);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      canCheckout: false,
      lineIssues: [
        { code: "MINIMUM_QUANTITY", productId: "p", variantId: "v" },
        { code: "PACKAGE_QUANTITY", productId: "p", variantId: "v" },
      ],
      totals: null,
    });
    expect(actionRequests()).toHaveLength(0);
  });
});

describe("quantityBreakOf", () => {
  const tiers = [
    { minimumQuantity: 100, priceExcludingVatMinor: 95, priceMinor: 115 },
    { minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 },
    { minimumQuantity: 500, priceExcludingVatMinor: 100, priceMinor: 121 },
  ];
  it("names a break cheaper than the base tier, never the base tier or a break at the base price", () => {
    expect(quantityBreakOf(tiers[0], tiers)).toBe(100);
    expect(quantityBreakOf(tiers[1], tiers)).toBeUndefined();
    expect(quantityBreakOf(tiers[2], tiers)).toBeUndefined();
    expect(quantityBreakOf(undefined, tiers)).toBeUndefined();
  });
});
