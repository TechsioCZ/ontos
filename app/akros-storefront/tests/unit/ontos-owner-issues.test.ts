import { Schema } from "effect";
import { StorefrontCatalogQuerySchema } from "@app/merchandise-storefront-contracts/storefront-records";
import type { Dictionary } from "@/i18n";
import type { OwnerIssue } from "@/ontos/owner-issues";
import { afterAll, beforeAll, describe, expect, it, rstest } from "@rstest/core";
import { quoteCart } from "@/ontos/quote";
import { ownerIssueText } from "@/ontos/owner-issues";
import { POST as orderRoute } from "@/app/api/ontos/orders/route";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";
import { cs } from "@/i18n/cs";
import { sk } from "@/i18n/sk";
import { en } from "@/i18n/en";
import type { MoneyFormat } from "@/lib/format";
import { getConfig } from "@/ontos/config";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { testMarket } from "../support/market-fixture";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { storefrontApiDouble } from "../support/storefront-api";

const eur: MoneyFormat = { currency: "EUR", locale: "en-GB" };
const czechOnly = /[ěřůĚŘŮ]/u;
const line = { label: "Bolts (M8)", minimumQuantity: 10, packageQuantity: 50, unit: "pcs" };
const codes = [
  "NOT_FOUND",
  "NOT_AVAILABLE",
  "NOT_OFFERED_IN_MARKET",
  "VARIANT_REQUIRED",
  "OUT_OF_STOCK",
  "INSUFFICIENT_STOCK",
  "AVAILABILITY_UNKNOWN",
  "MINIMUM_QUANTITY",
  "PACKAGE_QUANTITY",
  "PRICE_UNAVAILABLE",
  "PRICE_CHANGED",
  "SHIPPING_PRICE_CHANGED",
  "MARKET_UNAVAILABLE",
  "SOMETHING_NEW",
];
const czechOwnerMessage =
  "Šrouby: cena se změnila z 1,00 Kč na 2,00 Kč. Potvrďte prosím novou cenu.";

describe("owner issues are worded from their code, never from the owner's Czech message", () => {
  it.each([
    ["sk", sk],
    ["en", en],
  ])("words every owner code in %s without Czech", (_locale: string, t: Dictionary) => {
    const texts = codes.map((code) =>
      ownerIssueText(
        {
          availableQuantity: 7,
          code,
          currentUnitPriceMinor: 250,
          expectedUnitPriceMinor: 100,
          message: czechOwnerMessage,
        },
        line,
        t,
        eur,
      ),
    );
    expect(
      texts.filter((text) => !text || text === czechOwnerMessage || czechOnly.test(text)),
    ).toEqual([]);
  });

  it("keeps the numbers the owner and the catalog provide", () => {
    expect(
      ownerIssueText(
        { code: "PRICE_CHANGED", currentUnitPriceMinor: 250, expectedUnitPriceMinor: 100 },
        line,
        en,
        eur,
      ),
    ).toBe("Bolts (M8): the price changed from €1.00 to €2.50. Please confirm the new price.");
    expect(
      ownerIssueText({ availableQuantity: 7, code: "INSUFFICIENT_STOCK" }, line, en, eur),
    ).toBe("Bolts (M8): only 7 pcs available.");
    expect(ownerIssueText({ code: "PACKAGE_QUANTITY" }, line, sk, eur)).toBe(
      sk.server.cart.packageQuantity("Bolts (M8)", 50, "pcs"),
    );
    expect(
      ownerIssueText(
        { code: "SHIPPING_PRICE_CHANGED", currentUnitPriceMinor: 499 },
        undefined,
        en,
        eur,
      ),
    ).toBe("The shipping price changed to €4.99.");
    expect(ownerIssueText({ code: "MARKET_UNAVAILABLE" }, undefined, cs, eur)).toBe(
      "V tomto trhu nyní nelze objednávat.",
    );
    expect(ownerIssueText({ code: "PAYMENT_SHIPPING_MISMATCH" }, undefined, sk, eur)).toBe(
      "Zvolený spôsob platby nie je možné použiť so zvolenou dopravou. Vyberte, prosím, iný.",
    );
    expect(ownerIssueText({ code: "SHIPPING_UNAVAILABLE" }, undefined, cs, eur)).toBe(
      "Zvolený způsob dopravy není k dispozici. Vyberte prosím jiný.",
    );
  });

  it("falls back to a generic sentence when a number is missing", () => {
    expect(ownerIssueText({ code: "MINIMUM_QUANTITY" }, { label: "X" }, en, eur)).toBe(
      en.server.cart.quantityRejected("X"),
    );
    expect(ownerIssueText({ code: "PRICE_CHANGED" }, undefined, en, eur)).toBe(
      en.server.cart.priceChangedPlain(en.server.cart.fallbackItem),
    );
  });
});

const variant = {
  active: true,
  availability: "IN_STOCK",
  grossPriceMinor: 121,
  id: "v",
  minimumQuantity: 1,
  name: "3,5 × 16",
  priceMinor: 100,
  sku: "V-1",
  stockOnHand: 1000,
};
const product = {
  active: true,
  availability: "IN_STOCK",
  id: "p",
  name: "Vruty",
  slug: "vruty",
  variantRecords: [variant],
  variantSummary: { count: 1, minGrossPriceMinor: 121, stockOnHand: 1000, units: ["ks"] },
  vatRate: 21,
};
const cartLine = {
  imageAlt: "",
  imageSrc: "",
  minimumQuantity: 1,
  name: "Vruty",
  priceExcludingVatMinor: 100,
  priceMinor: 121,
  productId: "p",
  quantity: 10,
  sku: "V-1",
  slug: "vruty",
  stockCount: 1000,
  unit: "ks",
  variantId: "v",
  variantLabel: "3,5 × 16",
  vatRate: 21,
};
const rejected = {
  storefrontOrder: {
    issues: [
      {
        availableQuantity: 4,
        code: "INSUFFICIENT_STOCK",
        message: "Vruty (3,5 × 16): k dispozici je jen 4 ks.",
        productId: "p",
        variantId: "v",
      },
      {
        code: "PRICE_CHANGED",
        currentUnitPriceMinor: 130,
        expectedUnitPriceMinor: 121,
        message:
          "Vruty (3,5 × 16): cena se změnila z 1,21 Kč na 1,30 Kč. Potvrďte prosím novou cenu.",
        productId: "p",
        variantId: "v",
      },
    ],
    outcome: "REJECTED",
  },
};

interface OwnerVerdict {
  storefrontOrder: { issues: OwnerIssue[]; outcome: string };
}
let orderVerdict: OwnerVerdict = rejected;
type CatalogProductFixture = Omit<typeof product, "variantRecords"> & {
  variantRecords: (typeof variant & { packageQuantity?: number })[];
};
let catalogProducts: CatalogProductFixture[] = [product];
const reject = (code: string): OwnerVerdict => ({
  storefrontOrder: { issues: [{ code, productId: "p", variantId: "v" }], outcome: "REJECTED" },
});
const parseRead = Schema.decodeUnknownSync(
  Schema.Struct({ query: Schema.optionalKey(Schema.Unknown), readName: Schema.String }),
);
const parseCatalogQuery = Schema.decodeUnknownSync(
  Schema.Struct({
    view: Schema.Struct({
      storefrontCatalog: StorefrontCatalogQuerySchema,
      storefrontCheckout: Schema.optionalKey(Schema.Boolean),
    }),
  }),
);
const parseOrderResponse = Schema.decodeUnknownSync(
  Schema.Struct({
    issues: Schema.Array(Schema.Struct({ code: Schema.String, message: Schema.String })),
    message: Schema.String,
  }),
);

describe("cart quote and order speak the market language for owner rejections", () => {
  const markets = [
    { ...testMarket, jurisdiction: { code: "CZ", kind: "COUNTRY" } },
    {
      ...testMarket,
      currency: "EUR",
      formatLocale: "en-GB",
      jurisdiction: { code: "EU", kind: "REGION" },
      locale: "en",
      marketCode: "AKROS-EU",
      marketId: "0b3d6c1e-2f4a-4c5b-8d6e-7f8091a2b3c5",
    },
    {
      ...testMarket,
      formatLocale: "sk-SK",
      jurisdiction: { code: "SK", kind: "COUNTRY" },
      locale: "sk",
      marketCode: "AKROS-SK",
      marketId: "0b3d6c1e-2f4a-4c5b-8d6e-7f8091a2b3c6",
    },
  ];
  const originalBrowserUrl = window.location.href;
  let network: Awaited<ReturnType<typeof serveHttp>>;

  beforeAll(async () => {
    network = await serveHttp(
      storefrontApiDouble(
        () => Response.json({ state: "anonymous" }),
        ownerDouble(async (owner) => {
          const { path } = owner;
          if (path === "/merchandise/actions/place-storefront-order") {
            return Response.json(orderVerdict);
          }
          if (owner.readName === undefined) {
            throw new Error(`Unexpected owner request: ${owner.method} ${path}`);
          }

          const body = parseRead({
            audience: owner.owner,
            query: owner.query,
            readName: owner.readName,
          });
          const headers = {};
          if (body.readName === "current-market-catalog") {
            const { appId, legalEntityId } = getConfig();
            const effectivePeriod = { startsAt: "2020-01-01T00:00:00.000Z" };
            return Response.json(
              {
                associations: markets.map((market) => ({
                  channel: "B2C",
                  effectivePeriod,
                  marketRef: { resourceId: market.marketId },
                  sellingLegalEntityRef: { resourceId: legalEntityId },
                  storefrontRef: { appId },
                })),
                markets: markets.map((market) => ({
                  effectivePeriod,
                  jurisdictions: [market.jurisdiction],
                  lifecycle: "ACTIVE",
                  marketCode: market.marketCode,
                  marketRef: { resourceId: market.marketId },
                  sellingLegalEntityRef: { resourceId: legalEntityId },
                  supportedLocales: [market.formatLocale],
                })),
              },
              { headers },
            );
          }
          if (body.readName !== "records") {
            throw new Error("Unexpected catalog read");
          }
          const { view } = parseCatalogQuery(body.query);
          const { storefrontCatalog: catalog } = view;
          const market = markets.find((entry) => entry.marketId === catalog.marketId);
          if (!market) {
            throw new Error("Unknown owner market");
          }
          if (view.storefrontCheckout === true) {
            return Response.json(
              {
                checkout: {
                  carrierTrackingAvailable: false,
                  paymentAvailable: false,
                  paymentMethods: [
                    {
                      id: "CASH_ON_DELIVERY",
                      priceMinor: 0,
                      shippingMethodIds: ["PPL"],
                      title: "Platba v hotovosti",
                    },
                  ],
                  shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
                },
                market,
              },
              { headers },
            );
          }
          const full = catalog.fields === "full";
          return Response.json(
            {
              market,
              products: full ? catalogProducts : [],
              revision: full ? 3 : 7,
            },
            { headers },
          );
        }),
      ),
    );
    browserAt(network.origin);
    rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    stubStorefrontClient();
  });

  afterAll(async () => {
    try {
      await network.close();
    } finally {
      rstest.unstubAllEnvs();
      browserAt(originalBrowserUrl);
    }
  });

  it("rewords the owner's dry-run issues in English", async () => {
    const request = nextRequest(`${network.origin}/api/ontos/cart`, {
      headers: { "x-akros-market-locale": "en" },
    });
    let quote: Awaited<ReturnType<typeof quoteCart>>;
    try {
      quote = await request.run(() => quoteCart({ lines: [cartLine], version: 3 }, undefined, en));
    } finally {
      await request.close();
    }
    await network.idle();
    expect(quote.canCheckout).toBe(false);
    expect(quote.priceChanged).toBe(true);
    expect(quote.issues).toEqual([
      "Vruty (3,5 × 16): only 4 ks available.",
      "Vruty (3,5 × 16): the price changed from €1.21 to €1.30. Please confirm the new price.",
    ]);
    expect(quote.lineIssues.map((issue) => issue.code)).toEqual([
      "INSUFFICIENT_STOCK",
      "OWNER_REJECTED",
    ]);
  });

  it("keeps the Czech wording for the Czech market", async () => {
    const request = nextRequest(`${network.origin}/api/ontos/cart`, {
      headers: { "x-akros-market-locale": "cs" },
    });
    let quote: Awaited<ReturnType<typeof quoteCart>>;
    try {
      quote = await request.run(() => quoteCart({ lines: [cartLine], version: 3 }));
    } finally {
      await request.close();
    }
    await network.idle();
    expect(quote.issues[0]).toBe("Vruty (3,5 × 16): k dispozici je jen 4 ks.");
  });

  const placeOrder = async (
    orderLine: typeof cartLine & { quantityStep?: number },
    locale: string,
  ) => {
    const request = nextRequest(`${network.origin}/api/ontos/orders`, {
      body: JSON.stringify({
        cart: { lines: [orderLine], version: 3 },
        clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
        draft: {
          ...createCheckoutDraft(),
          // An address in the market's own country: a market takes orders only to its countries.
          billing:
            locale === "sk"
              ? {
                  city: "Bratislava",
                  country: "SK",
                  firstName: "Guest",
                  lastName: "Test",
                  phone: "+421905123456",
                  postalCode: "811 01",
                  street: "Test 1",
                }
              : {
                  city: "Brno",
                  country: "CZ",
                  firstName: "Guest",
                  lastName: "Test",
                  phone: "+420777123456",
                  postalCode: "60200",
                  street: "Test 1",
                },
          deliveryId: "PPL",
          email: "guest@example.test",
          paymentMethodId: "CASH_ON_DELIVERY",
        },
        terms: { paymentMinor: 0, shippingMinor: 12_900 },
      }),
      headers: {
        "content-type": "application/json",
        origin: network.origin,
        "x-akros-market-locale": locale,
      },
      method: "POST",
    });
    let response: Awaited<ReturnType<typeof orderRoute>>;
    try {
      response = await request.run(() => orderRoute(request.request));
    } finally {
      await request.close();
    }
    await network.idle();
    expect(response.status).toBe(409);
    return parseOrderResponse(await response.json());
  };

  it("rewords a rejected order in Slovak (409)", async () => {
    const body = await placeOrder(cartLine, "sk");
    expect(body.issues.map((issue) => issue.code)).toEqual(["INSUFFICIENT_STOCK", "PRICE_CHANGED"]);
    expect(body.issues[0]?.message).toBe(
      sk.server.cart.insufficientStock("Vruty (3,5 × 16)", 4, "ks"),
    );
    expect(body.message).not.toMatch(czechOnly);
  });

  it("names the owner's current quantity rule, never the browser's cart line (409)", async () => {
    // The browser's line claims an unpackaged unit sold from one piece.
    const browserLine = { ...cartLine, minimumQuantity: 1, quantityStep: 1 };
    try {
      orderVerdict = reject("PACKAGE_QUANTITY");
      catalogProducts = [{ ...product, variantRecords: [{ ...variant, packageQuantity: 10 }] }];
      const packaged = await placeOrder({ ...browserLine, quantity: 11 }, "cs");
      expect(packaged.message).toBe(cs.server.cart.packageQuantity("Vruty (3,5 × 16)", 10, "ks"));
      orderVerdict = reject("MINIMUM_QUANTITY");
      catalogProducts = [{ ...product, variantRecords: [{ ...variant, minimumQuantity: 5 }] }];
      const unpackaged = await placeOrder({ ...browserLine, quantity: 2 }, "cs");
      expect(unpackaged.message).toBe(cs.server.cart.minimumQuantity("Vruty (3,5 × 16)", 5, "ks"));
    } finally {
      orderVerdict = rejected;
      catalogProducts = [product];
    }
  });
});
