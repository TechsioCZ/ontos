import assert from "node:assert/strict";
import type { VariantRecordSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import type { StorefrontOrderResultSchema } from "@app/merchandise-storefront-contracts/storefront-order";
import type { CartState } from "@/features/cart/cart-state";
import type { OwnerIssue } from "@/ontos/owner-issues";
import { afterAll, beforeAll, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { CatalogProduct } from "@/ontos/catalog-types";
import { quantityBreakOf, quoteCart } from "@/ontos/quote";
import { clearSharedReads } from "@/ontos/shared-read";
import { POST as quoteRoute } from "@/app/api/ontos/cart/route";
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
  products: ReturnType<typeof product>[];
  revision: number;
}
interface QuoteOwnerFixture {
  storefrontOrder: Pick<
    typeof StorefrontOrderResultSchema.Encoded,
    "outcome" | "totalMinor" | "totalVatMinor"
  > & {
    issues: OwnerIssue[];
    lines?: Pick<
      (typeof StorefrontOrderResultSchema.Encoded.lines)[number],
      "productId" | "variantId" | "cut"
    >[];
  };
}
let catalog: QuoteCatalogFixture;
let ownerAnswer: QuoteOwnerFixture;
let network: Awaited<ReturnType<typeof serveHttp>>;
const actionPath = "/merchandise/actions/place-storefront-order";
/** The Action requests merchandise received, as the edge sent them. */
const actionSent: Request[] = [];
const actionRequests = () => actionSent;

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
      assert.equal(query.pageSize, 1);
      assert.deepEqual(query.productIds, ["p"]);
      assert.deepEqual(query.variantIds, ["v"]);
    }
    return Response.json(
      {
        ...(query.mode === "categories" ? { products: [] } : catalog),
        market: { configured: true, currency: "CZK", marketId: query.marketId },
      },
      { headers },
    );
  });
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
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
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", seller.resourceId);
});

afterAll(async () => {
  await network.close();
  browserAt(initialBrowserUrl);
  rstest.unstubAllEnvs();
});

beforeEach(async () => {
  await network.idle();
  clearSharedReads();
  network.requests.length = 0;
  actionSent.length = 0;
  catalog = { products: [product({})], revision: 3 };
  ownerAnswer = {
    storefrontOrder: { issues: [], outcome: "VALID", totalMinor: 54_500, totalVatMinor: 9459 },
  };
});

const quoteInRequest = async (...args: Parameters<typeof quoteCart>) => {
  const context = nextRequest(`${network.origin}/api/ontos/cart`, {
    headers: { "x-akros-market-locale": "cs" },
  });
  try {
    return await context.run(() => quoteCart(...args));
  } finally {
    await context.close();
    await network.idle();
  }
};

describe("server cart quote", () => {
  it("returns the owner's breakdown and requires confirmation if the cutting charge changes", async () => {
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
      canCheckout: false,
      cart: { lines: [{ cutQuote }] },
      priceChanged: true,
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
    expect(quote.issues).toEqual(["Vruty (3,5 × 16): objednejte násobky 10 ks."]);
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
  it("resolves one directory and selected offer for the entire quote", async () => {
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
        .filter((read) => read.query?.view?.storefrontCatalog?.mode === "categories")
        .map((read) => read.query.view.storefrontCatalog),
    ).toEqual([{ includeCategories: false, marketId: testMarket.marketId, mode: "categories" }]);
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
  it("blocks an item whose owner availability is UNKNOWN, naming the variant, without asking OntOS to order", async () => {
    catalog = { products: [product({ availability: "UNKNOWN" })], revision: 3 };
    const quote = await quoteInRequest(cart(10, 121));
    expect(quote.canCheckout).toBe(false);
    expect(quote.lineIssues).toEqual([
      expect.objectContaining({ code: "AVAILABILITY_UNKNOWN", productId: "p", variantId: "v" }),
    ]);
    expect(quote.issues[0]).toMatch(/^Vruty \(3,5 × 16\): dostupnost nelze ověřit/u);
    expect(actionRequests()).toEqual([]);
  });

  it("blocks an unpriced item", async () => {
    catalog = { products: [product({ grossPriceMinor: 0, priceMinor: 0 })], revision: 3 };
    const quote = await quoteInRequest(cart(10, 0));
    expect(quote.canCheckout).toBe(false);
    expect(quote.lineIssues[0]?.code).toBe("PRICE_UNAVAILABLE");
    expect(quote.issues[0]).toMatch(/cena není dostupná/u);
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

  it("moves a line whose quantity reached a break to that break without asking to accept a new price", async () => {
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

  it("still asks to accept a price the catalog no longer publishes", async () => {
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
    expect(quote.canCheckout).toBe(false);
    expect(quote.cart.lines[0]).toMatchObject({ priceExcludingVatMinor: 99, priceMinor: 120 });
    expect(actionRequests()).toHaveLength(0);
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
    expect(quote.issues).toEqual(["Zvolený způsob dopravy není k dispozici. Vyberte prosím jiný."]);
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

interface QuoteRequestFixture {
  cart: CartState;
}
const ask = (body: QuoteRequestFixture, locale?: string) => {
  const headers = new Headers({ "content-type": "application/json" });
  if (locale !== undefined) {
    headers.set("x-akros-market-locale", locale);
  }
  return fetch(`${network.origin}/api/ontos/cart`, {
    body: JSON.stringify(body),
    headers,
    method: "POST",
  });
};

describe("cart quote messages follow the market language", () => {
  it.each([
    ["cs", "Vruty (3,5 × 16): dostupnost nelze ověřit, objednávku proto nelze dokončit."],
    ["sk", "Vruty (3,5 × 16): dostupnosť nemožno overiť, objednávku preto nemožno dokončiť."],
    ["en", "Vruty (3,5 × 16): availability cannot be verified, so the order cannot be completed."],
    ["de", "Vruty (3,5 × 16): availability cannot be verified"],
  ])("words a blocked line for locale %s", async (locale: string, expected: string) => {
    catalog = { products: [product({ availability: "UNKNOWN" })], revision: 3 };
    const response = await ask({ cart: cart(10, 121) }, locale);
    expect(response.status).toBe(200);
    const quote = await response.json();
    expect(quote.issues[0]).toContain(expected);
  });
  it.each([
    [undefined, "Neplatný košík."],
    ["sk", "Neplatný košík."],
    ["en", "Invalid cart."],
  ])(
    "refuses an invalid cart for locale %s with the same validation",
    async (locale: string | undefined, message: string) => {
      const response = await ask({ cart: { lines: [], version: 3 } }, locale);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message });
    },
  );
  it("words a package-quantity issue in Slovak and English", async () => {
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
    const skResponse = await ask({ cart: cart(10, 121) }, "sk");
    const sk = await skResponse.json();
    expect(sk.issues).toContain("Vruty (3,5 × 16): objednajte násobky 50 ks.");
    const enResponse = await ask({ cart: cart(10, 121) }, "en");
    const en = await enResponse.json();
    expect(en.issues).toContain("Vruty (3,5 × 16): order multiples of 50 ks.");
    const csResponse = await ask({ cart: cart(10, 121) }, "cs");
    const cs = await csResponse.json();
    expect(cs.issues).toContain("Vruty (3,5 × 16): objednejte násobky 50 ks.");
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
