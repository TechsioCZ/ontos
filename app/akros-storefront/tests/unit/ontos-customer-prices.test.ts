// @vitest-environment node
import { createOperation } from "@ontos/storefront-runtime";
import { CatalogPagePriceSchema } from "@app/pricing-contracts/catalog-page-prices";
import { Layer, ManagedRuntime, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectProducts } from "@/ontos/catalog-projection";
import { createCustomerPriceReader } from "@/ontos/customer-prices";
import type { CustomerPriceAccountPort } from "@/ontos/customer-prices";

const portalRequest = vi.fn<CustomerPriceAccountPort["portalRequest"]>();
const readAccount = vi.fn<CustomerPriceAccountPort["readAccount"]>();
const requestPortal = vi.fn<CustomerPriceAccountPort["requestPortal"]>();
const logError = vi.fn<(...data: readonly unknown[]) => void>();
const withCustomerPrices = createCustomerPriceReader({ portalRequest, readAccount, requestPortal });
const fixtureOrigin = "https://fixture.invalid";

// Isolated contract fixtures, not AKROS customer bindings or assertions about live prices.
const tenantId = "55555555-5555-4555-8555-555555555555";
const legalEntityId = "66666666-6666-4666-8666-666666666666";
const productId = "11111111-1111-4111-8111-111111111111";
const variantId = "22222222-2222-4222-8222-222222222222";
const unitId = "44444444-4444-4444-8444-444444444444";
const item = {
  catalogSelection: {
    productRef: {
      moduleId: "commerce.catalog",
      resourceId: productId,
      resourceType: "commerce.catalog.product",
      tenantId,
    },
    variantRef: {
      moduleId: "commerce.catalog",
      resourceId: variantId,
      resourceType: "commerce.catalog.variant",
      tenantId,
    },
  },
  unitBasis: {
    quantity: "1",
    unitRef: {
      moduleId: "commerce.catalog",
      resourceId: unitId,
      resourceType: "commerce.catalog.product-unit",
      tenantId,
    },
  },
};
const sharedPage = () =>
  projectProducts({
    products: [
      {
        active: true,
        availability: "IN_STOCK",
        catalogProductId: productId,
        catalogVariantId: variantId,
        currentPriceMinor: 100,
        grossPriceMinor: 121,
        id: "fixture-product",
        name: "Contract fixture",
        sku: "FIXTURE-ONLY",
        slug: "fixture-product",
        stockOnHand: 10,
        vatRate: 21,
      },
    ],
    revision: 1,
  });
const noGroupPrice = {
  _tag: "PRICE_FOUND",
  ...item,
  channelId: "B2C",
  priceGroupSelector: { kind: "NO_GROUP" },
  priceRef: {
    moduleId: "commerce.pricing",
    resourceId: "77777777-7777-4777-8777-777777777777",
    resourceType: "commerce.pricing.price",
    tenantId,
  },
  priceRevision: {
    effectiveFrom: "2026-11-01T00:00:00.000Z",
    monetaryAmount: { amount: "1.000000000", currencyCode: "CZK" },
    monetaryBoundary: "PRE_TAX",
    revision: 1,
    revisionId: "88888888-8888-4888-8888-888888888888",
  },
  quantityTiers: { _tag: "QUANTITY_TIERS_CURRENT", tiers: [] },
};
const refusals = [
  { _tag: "PRICING_CONFLICT", reason: "COMPETING_CURRENT_EXACT_PRICES", retryable: false },
  { _tag: "PRICING_CONFLICT", reason: "INCONSISTENT_ASSIGNMENT", retryable: false },
  { _tag: "PRICING_CONFIGURATION_ERROR", reason: "BROKEN_ASSIGNMENT", retryable: false },
  { _tag: "PRICING_INDETERMINATE", reason: "OWNER_STATE_UNAVAILABLE", retryable: true },
  { _tag: "PRICING_INDETERMINATE", reason: "OWNER_STATE_UNVERIFIABLE", retryable: true },
];
const answer = (prices: readonly unknown[]) => {
  vi.mocked(portalRequest).mockResolvedValue(
    Response.json({ _tag: "CATALOG_PAGE_PRICED", prices }),
  );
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
  vi.clearAllMocks();
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  vi.stubEnv(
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
  vi.mocked(requestPortal).mockResolvedValue({
    cookie: "commerce-portal.session_token=fixture-only",
    origin: fixtureOrigin,
  });
  vi.mocked(readAccount).mockResolvedValue({
    email: "fixture@example.invalid",
    id: "fixture-account",
    name: "Contract fixture",
    partyId: "fixture-party",
    tenantId,
  });
  vi.spyOn(console, "error").mockImplementation(logError);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("customer catalogue price refusals at the charge boundary", () => {
  it.each(refusals)(
    "refuses a charge for $reason instead of using shared prices",
    async (refusal) => {
      const price = { ...item, ...refusal };
      expect(Schema.is(CatalogPagePriceSchema)(price)).toBe(true);
      answer([price]);
      const page = sharedPage();
      expect(page.products).toHaveLength(1);
      await expect(readPrices(page, true)).rejects.toThrow(
        `Customer group prices unavailable: ${refusal.reason} for ${variantId}`,
      );
      expect(page.products[0]?.customerPrice).toBeUndefined();
      expect(page.products[0]?.priceMinor).toBe(121);
    },
  );

  it.each(refusals)("preserves noncharged shared display for $reason", async (refusal) => {
    answer([{ ...item, ...refusal }]);
    const page = sharedPage();
    await expect(readPrices(page, false)).resolves.toBe(page);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("does not let an otherwise priced variant hide a later terminal refusal", async () => {
    answer([noGroupPrice, { ...item, ...refusals[0] }]);
    await expect(readPrices(sharedPage(), true)).rejects.toThrow(
      "Customer group prices unavailable",
    );
  });

  it.each([noGroupPrice, { ...item, _tag: "NO_APPLICABLE_PRICE", retryable: false }])(
    "preserves the existing shared policy for $_tag, not a conflict",
    async (price) => {
      expect(Schema.is(CatalogPagePriceSchema)(price)).toBe(true);
      answer([price]);
      const page = sharedPage();
      await expect(readPrices(page, true)).resolves.toBe(page);
      expect(logError).not.toHaveBeenCalled();
    },
  );

  it("keeps a valid own-group price beside an unrecognized item without mutating the shared page", async () => {
    const groupId = "33333333-3333-4333-8333-333333333333";
    const price = {
      ...noGroupPrice,
      priceGroupSelector: {
        kind: "PRICE_GROUP",
        priceGroupRef: {
          moduleId: "pricing.price-group-catalog",
          resourceId: groupId,
          resourceType: "pricing.price-group-catalog.price-group",
          tenantId,
        },
      },
    };
    expect(Schema.is(CatalogPagePriceSchema)(price)).toBe(true);
    answer([{ _tag: "UNRECOGNIZED_ITEM" }, price]);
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

  it("leaves a guest at the shared price without reading customer prices", async () => {
    vi.mocked(requestPortal).mockResolvedValue({ cookie: null, origin: fixtureOrigin });
    const page = sharedPage();
    await expect(readPrices(page, true)).resolves.toBe(page);
    expect(portalRequest).not.toHaveBeenCalled();
    expect(readAccount).not.toHaveBeenCalled();
  });
});
