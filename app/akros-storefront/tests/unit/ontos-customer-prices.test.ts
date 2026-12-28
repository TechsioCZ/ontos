import type { readProducts as catalogRead } from "@/ontos/catalog-server";
import { createOperation } from "@ontos/storefront-runtime";
import { Layer, ManagedRuntime } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { projectProducts } from "@/ontos/catalog-projection";
import { inChannel } from "@/ontos/channel";
import {
  createCustomerPriceReader,
  dealerDiscountOf,
  groupPriceClaimOf,
} from "@/ontos/customer-prices";
import type { CustomerPriceAccountPort } from "@/ontos/customer-prices";

const portalRequest = rstest.fn<CustomerPriceAccountPort["portalRequest"]>();
const requestPortal = rstest.fn<CustomerPriceAccountPort["requestPortal"]>();
const logError = rstest.fn<(...data: readonly unknown[]) => void>();
const readProducts = rstest.fn<typeof catalogRead>();
const withCustomerPrices = createCustomerPriceReader(
  { portalRequest, requestPortal },
  async () => ({ readProducts }),
);
const fixtureOrigin = "https://fixture.invalid";

// Isolated contract fixtures, not AKROS customer bindings or assertions about live prices.
const legalEntityId = "66666666-6666-4666-8666-666666666666";
const productId = "11111111-1111-4111-8111-111111111111";
const variantId = "22222222-2222-4222-8222-222222222222";
const unitId = "44444444-4444-4444-8444-444444444444";
const groupId = "33333333-3333-4333-8333-333333333333";
const sharedPage = (eligibility: { discountsExcluded?: boolean } = {}, sku = "FIXTURE-ONLY") =>
  projectProducts({
    products: [
      {
        active: true,
        availability: "IN_STOCK",
        catalogProductId: productId,
        catalogVariantId: variantId,
        ...eligibility,
        currentPriceMinor: 100,
        grossPriceMinor: 121,
        id: "fixture-product",
        name: "Contract fixture",
        sku,
        slug: "fixture-product",
        stockOnHand: 10,
        vatRate: 21,
      },
    ],
    revision: 1,
  });
/** The edge's answer of each variant (`portal-account.prices`). */
const noGroupPrice = {
  currencyCode: "CZK",
  netAmount: "1.000000000",
  outcome: "PRICE_FOUND",
  variantId,
};
const groupPrice = { ...noGroupPrice, priceGroupId: groupId };
const refusals = ["PRICING_CONFLICT", "PRICING_CONFIGURATION_ERROR", "PRICING_INDETERMINATE"].map(
  (outcome) => ({ outcome, variantId }),
);
const answer = (prices: readonly unknown[]) => {
  rstest.mocked(portalRequest).mockResolvedValue(Response.json({ outcome: "PRICED", prices }));
};
const readPrices = async (page: Parameters<typeof withCustomerPrices>[0], failClosed: boolean) => {
  const runtime = ManagedRuntime.make(Layer.empty);
  try {
    const operation = await runtime.runPromise(createOperation());
    try {
      return await withCustomerPrices(page, operation, failClosed);
    } finally {
      operation.dispose();
    }
  } finally {
    await runtime.dispose();
  }
};

beforeEach(() => {
  rstest.clearAllMocks();
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  rstest.stubEnv(
    "ONTOS_STOREFRONT_ERP_OFFERS",
    JSON.stringify({
      [legalEntityId]: {
        channelId: "B2C",
        currencyCode: "CZK",
        marketId: "cz",
        unitId,
        unitQuantity: "1",
      },
    }),
  );
  rstest.mocked(requestPortal).mockResolvedValue({
    cookie: "commerce-portal.session_token=fixture-only",
    origin: fixtureOrigin,
  });
  rstest.spyOn(console, "error").mockImplementation(logError);
});
afterEach(() => {
  rstest.restoreAllMocks();
  rstest.unstubAllEnvs();
});

const listing = (count: number) => {
  const products = [1, 2, 3].map((id) => ({
    catalogProductId: `${id}${productId.slice(1)}`,
    id: `group-${id}`,
    slug: `group-${id}`,
    variantSummary: { count, minGrossPriceMinor: 121 },
    vatRate: 21,
  }));
  const prices = products.map(({ catalogProductId }) => ({
    ...groupPrice,
    netAmount: "0.80",
    variantId: catalogProductId,
  }));
  answer(prices);
  const full = products.map((product) => ({
    ...product,
    variantRecords: Array.from({ length: count }, (_, index) => ({
      catalogVariantId: index === 0 ? product.catalogProductId : undefined,
      grossPriceMinor: 121,
      id: `${product.id}-${index}`,
      priceMinor: 100,
    })),
  }));
  return { full, page: projectProducts({ products, revision: 1 }) };
};

it("picks the customer's cheapest in-stock variant, not a cheaper backorder or a later break", async () => {
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
  const { full } = listing(2);
  const [product] = full;
  const page = projectProducts({
    products: [
      {
        ...product,
        variantRecords: [
          { ...product.variantRecords[0], availability: "OUT_OF_STOCK", stockOnHand: 0 },
          {
            ...product.variantRecords[1],
            availability: "IN_STOCK",
            priceTiers: [{ minimumQuantity: 500, priceExcludingVatMinor: 50, priceMinor: 61 }],
            stockOnHand: 500,
          },
        ],
      },
    ],
    revision: 1,
  });
  const result = await readPrices(page, true);
  expect(result.products[0]?.detail.variants[0]?.priceMinor).toBe(97);
  expect(result.products[0]?.variantSummary).toMatchObject({
    minGrossPriceMinor: 121,
    minNetPriceMinor: 100,
  });
});

it.each([120, 10])("prices all three listing cards with %i variants each", async (count) => {
  const { full, page } = listing(count);
  const size = Math.floor(200 / count);
  readProducts.mockImplementation(async ({ offset = 0 }) =>
    projectProducts({
      products: full.slice(offset, offset + size),
      productsNextOffset: offset + size < full.length ? offset + size : undefined,
      revision: 1,
    }),
  );
  const priced = await readPrices(page, false);
  expect({
    prices: priced.products.map((card) => card.priceMinor),
    reads: readProducts.mock.calls.length,
  }).toEqual({ prices: [97, 97, 97], reads: count === 120 ? 3 : 1 });
  expect(page.products.map((card) => card.priceMinor)).toEqual([121, 121, 121]);
});

it.each(["failed", "repeated", "missing"])(
  "keeps customer prices for covered cards on a %s continuation",
  async (reason) => {
    const { full, page } = listing(120);
    readProducts.mockResolvedValueOnce(
      projectProducts({ products: full.slice(0, 1), productsNextOffset: 1, revision: 1 }),
    );
    if (reason === "failed") {
      readProducts.mockRejectedValueOnce(new Error("unavailable"));
    } else {
      readProducts.mockResolvedValueOnce(
        projectProducts({
          products: full.slice(1, 2),
          productsNextOffset: reason === "repeated" ? 1 : undefined,
          revision: 1,
        }),
      );
    }
    const priced = await readPrices(page, false);
    expect(priced.products.map((card) => card.priceMinor)).toEqual(
      reason === "failed" ? [97, 121, 121] : [97, 97, 121],
    );
    expect(readProducts).toHaveBeenCalledTimes(2);
    expect(page.products.map((card) => card.priceMinor)).toEqual([121, 121, 121]);
  },
);

describe("customer catalogue price refusals at the charge boundary", () => {
  it.each(refusals)(
    "refuses a charge for $outcome instead of using shared prices",
    async (refusal) => {
      answer([refusal]);
      const page = sharedPage();
      expect(page.products).toHaveLength(1);
      await expect(readPrices(page, true)).rejects.toBeInstanceOf(Error);
      expect(portalRequest).toHaveBeenCalledTimes(1);
      expect(portalRequest.mock.calls[0]?.[3]).toMatchObject({
        marketId: "cz",
        variants: [{ productId, variantId }],
      });
      expect(logError).not.toHaveBeenCalled();
      expect(page.products[0]?.customerPrice).toBeUndefined();
      expect(page.products[0]?.priceMinor).toBe(121);
    },
  );

  it.each(refusals)("preserves noncharged shared display for $outcome", async (refusal) => {
    answer([refusal]);
    const page = sharedPage();
    await expect(readPrices(page, false)).resolves.toBe(page);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("does not let an otherwise priced variant hide a later terminal refusal", async () => {
    answer([noGroupPrice, refusals[0]]);
    await expect(readPrices(sharedPage(), true)).rejects.toBeInstanceOf(Error);
    expect(portalRequest).toHaveBeenCalledTimes(1);
    expect(portalRequest.mock.calls[0]?.[3]).toMatchObject({
      marketId: "cz",
      variants: [{ productId, variantId }],
    });
    expect(logError).not.toHaveBeenCalled();
  });

  it.each([noGroupPrice, { outcome: "NO_APPLICABLE_PRICE", variantId }])(
    "preserves the existing shared policy for $outcome without a Price Group, not a conflict",
    async (price) => {
      answer([price]);
      const page = sharedPage();
      await expect(readPrices(page, true)).resolves.toBe(page);
      expect(logError).not.toHaveBeenCalled();
    },
  );

  it("asks one page of the customer's prices in the configured Market, currency and unit", async () => {
    answer([groupPrice]);
    await readPrices(sharedPage(), true);
    expect(portalRequest).toHaveBeenCalledWith(
      "prices",
      fixtureOrigin,
      "commerce-portal.session_token=fixture-only",
      {
        currencyCode: "CZK",
        marketId: "cz",
        unit: { quantity: "1", unitId },
        variants: [{ productId, variantId }],
      },
      undefined,
      expect.anything(),
    );
  });

  it("discounts eligible group prices after list selection and sends the original list price separately", async () => {
    portalRequest.mockResolvedValue(
      Response.json({
        dealerDiscountBps: 1000,
        outcome: "PRICED",
        prices: [{ ...groupPrice, netAmount: "2.85" }],
      }),
    );
    const page = await readPrices(sharedPage({ discountsExcluded: false }), true);
    const line = { productId: "fixture-product" };
    expect(page.products[0]?.customerPrice?.netMinor).toBe(257);
    expect(groupPriceClaimOf(page, line)?.netMinor).toBe(285);
    expect(dealerDiscountOf(page, line)).toBe(1000);
  });

  it("keeps quantity breaks when discounting the public schedule and does not fabricate a group", async () => {
    portalRequest.mockResolvedValue(
      Response.json({ dealerDiscountBps: 1250, outcome: "PRICED", prices: [noGroupPrice] }),
    );
    const shared = sharedPage({ discountsExcluded: false });
    shared.products[0]?.detail.priceTiers.push({
      minimumQuantity: 5,
      priceExcludingVatMinor: 80,
      priceMinor: 97,
    });
    const page = await readPrices(shared, true);
    expect(page.products[0]?.detail.priceTiers.map((tier) => tier.priceExcludingVatMinor)).toEqual([
      88, 70,
    ]);
    expect(groupPriceClaimOf(page, { productId: "fixture-product" })).toBeUndefined();
    expect(shared.products[0]?.detail.priceTiers[1]?.priceExcludingVatMinor).toBe(80);
  });

  it("excludes AKROS metal from dealer discounts without removing its quantity breaks", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    portalRequest.mockResolvedValue(
      Response.json({ dealerDiscountBps: 1000, outcome: "PRICED", prices: [noGroupPrice] }),
    );
    const page = sharedPage({ discountsExcluded: false }, "31001");
    page.products[0]?.detail.priceTiers.push({
      minimumQuantity: 5,
      priceExcludingVatMinor: 80,
      priceMinor: 97,
    });
    const priced = await readPrices(page, true);
    expect(dealerDiscountOf(priced, { productId: "fixture-product" })).toBeUndefined();
    expect(
      priced.products[0]?.detail.priceTiers.map((tier) => tier.priceExcludingVatMinor),
    ).toEqual([100, 80]);
  });

  it.each([true, undefined])(
    "does not discount cards excluded or not yet confirmed: %s",
    async (excluded) => {
      portalRequest.mockResolvedValue(
        Response.json({ dealerDiscountBps: 1000, outcome: "PRICED", prices: [noGroupPrice] }),
      );
      const page = await readPrices(
        sharedPage(excluded === undefined ? {} : { discountsExcluded: excluded }),
        true,
      );
      expect(page.products[0]?.customerPrice).toBeUndefined();
    },
  );

  it("keeps an own-group price without mutating the shared page", async () => {
    answer([groupPrice]);
    const page = sharedPage();
    const priced = await readPrices(page, true);
    expect(priced.products[0]?.customerPrice).toMatchObject({
      basePriceMinor: 121,
      catalogVariantId: variantId,
      netMinor: 100,
      priceGroupId: groupId,
    });
    expect(page.products[0]?.customerPrice).toBeUndefined();
    expect(logError).not.toHaveBeenCalled();
  });

  it("refuses a charge for an own-group price with more than two decimals instead of rounding it or using the shared price", async () => {
    answer([{ ...groupPrice, netAmount: "0.364000000" }]);
    const page = sharedPage();
    await expect(readPrices(page, true)).rejects.toBeInstanceOf(Error);
    expect(portalRequest).toHaveBeenCalledTimes(1);
    expect(portalRequest.mock.calls[0]?.[3]).toMatchObject({
      marketId: "cz",
      variants: [{ productId, variantId }],
    });
    expect(logError).not.toHaveBeenCalled();
    expect(page.products[0]?.customerPrice).toBeUndefined();
  });

  it("keeps an exact own-group price with trailing zeros", async () => {
    answer([{ ...groupPrice, netAmount: "17.090000000" }]);
    const priced = await readPrices(sharedPage(), true);
    expect(priced.products[0]?.customerPrice).toMatchObject({
      netMinor: 1709,
      priceGroupId: groupId,
    });
  });

  it("refuses a charge for a page the edge did not price", async () => {
    rstest
      .mocked(portalRequest)
      .mockResolvedValue(Response.json({ outcome: "CURRENCY_NOT_CURRENT" }));
    await expect(readPrices(sharedPage(), true)).rejects.toBeInstanceOf(Error);
    expect(portalRequest).toHaveBeenCalledTimes(1);
    expect(portalRequest.mock.calls[0]?.[3]).toMatchObject({
      marketId: "cz",
      variants: [{ productId, variantId }],
    });
    expect(logError).not.toHaveBeenCalled();
  });

  it("leaves a guest at the shared price without reading customer prices", async () => {
    rstest.mocked(requestPortal).mockResolvedValue({ cookie: null, origin: fixtureOrigin });
    const page = sharedPage();
    await expect(readPrices(page, true)).resolves.toBe(page);
    expect(portalRequest).not.toHaveBeenCalled();
  });
});

it("uses the B2B session's ERP amount and group for the quote claim without changing the shared catalog", async () => {
  rstest.stubEnv(
    "AKROS_B2B_ERP_OFFERS",
    `{"${legalEntityId}":{"channelId":"B2B","currencyCode":"CZK","marketId":"wholesale","unitId":"${unitId}","unitQuantity":"1"}}`,
  );
  const original = sharedPage();
  answer([{ ...groupPrice, netAmount: "0.750000000" }]);
  const priced = await inChannel("B2B", () => readPrices(original, true));
  const line = { productId: "fixture-product" };
  expect(groupPriceClaimOf(priced, line)).toEqual({
    catalogVariantId: variantId,
    netMinor: 75,
    priceGroupId: groupId,
  });
  expect(groupPriceClaimOf(original, line)).toBeUndefined();
  expect(portalRequest).toHaveBeenCalledWith(
    "prices",
    fixtureOrigin,
    "commerce-portal.session_token=fixture-only",
    expect.objectContaining({ marketId: "wholesale" }),
    undefined,
    expect.anything(),
  );
});
