import { StorefrontCatalogPricesQuestionSchema } from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import type { StorefrontCatalogPricesQuestion } from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { Exit, Schema } from "effect";
import { storefrontRuntime } from "@/ontos/runtime";
import { readOwnerPrices } from "@/ontos/owner-prices";
import { browserAt, serveHttp } from "../support/http";
import {
  STOREFRONT_API_PATH,
  stubStorefrontClient,
  TOKEN_PATH,
  tokenAnswer,
} from "../support/owner-relay";

const marketId = "11111111-1111-4111-8111-111111111111";
const productId = "22222222-2222-4222-8222-222222222222";
const unitId = "33333333-3333-4333-8333-333333333333";
const priceGroupId = "55555555-5555-4555-8555-555555555555";
const market = { currency: "CZK", formatLocale: "cs-CZ", marketId };
const customer = {
  cookie: "staff=ignored; commerce-portal.session_token=fixture",
  origin: "https://shop.example.cz",
};
const selection = (id: number) => ({
  productId,
  unitId,
  variantId: `44444444-4444-4444-8444-${String(id).padStart(12, "0")}`,
});
const variant = (id: number, firstOrderableQuantity = 1) => ({
  ...selection(id),
  firstOrderableQuantity,
  minimumQuantity: 1,
});
const evaluatedAt = "2026-12-01T08:00:00.000Z";
const currencyCode = market.currency;
const price = (id: number) => ({
  ...selection(id),
  baseNetAmount: "1.500000000",
  display: {
    amount: "1.5",
    authority: "DISPLAY_ONLY",
    currencyCode,
    evaluatedAt,
    outcome: "PRICED",
    quantity: "1",
    taxBasis: "PRE_TAX",
    taxInclusive: {
      amount: "1.82",
      currencyCode,
      reduction: { referenceAmount: "2", startedAt: evaluatedAt },
      vatRatePercent: "21.00",
    },
    unitId,
    variantId: selection(id).variantId,
  },
  outcome: "PRICED",
  tiers: [{ netAmount: "1.25", thresholdQuantity: "5.000" }],
});
let network: Awaited<ReturnType<typeof serveHttp>>;
let asked: StorefrontCatalogPricesQuestion[];
let answer: (question: StorefrontCatalogPricesQuestion) => Response;
const page = (items: readonly unknown[], dealerDiscountBps?: number) =>
  Response.json({ currencyCode, dealerDiscountBps, items, marketId });

beforeEach(async () => {
  asked = [];
  answer = () => page([]);
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === TOKEN_PATH) {
      return tokenAnswer();
    }
    if (path !== `${STOREFRONT_API_PATH}/catalog-reads/prices` || request.method !== "POST") {
      return new Response(null, { status: 404 });
    }
    const question = Schema.decodeUnknownSync(StorefrontCatalogPricesQuestionSchema)(
      await request.json(),
      { onExcessProperty: "error" },
    );
    asked.push(question);
    return answer(question);
  });
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
});
afterEach(async () => {
  rstest.unstubAllEnvs();
  await network.close();
});

describe("Catalog owner prices", () => {
  it("prices a set once; the first orderable quantity selects the shown break, not a sale", async () => {
    answer = () => page([price(1), price(2)]);
    const result = await storefrontRuntime.runPromise(
      readOwnerPrices({ market, variants: [variant(1), variant(2, 6), variant(1)] }),
    );
    expect(asked).toEqual([
      { customer: false, items: [selection(1), selection(2)], locale: "cs-CZ", marketId },
    ]);
    expect(result.get(selection(1).variantId)).toStrictEqual({
      currency: "CZK",
      originalPriceMinor: 200,
      priceExcludingVatMinor: 150,
      priceMinor: 182,
      priceTiers: [
        { minimumQuantity: 1, priceExcludingVatMinor: 150, priceMinor: 182 },
        { minimumQuantity: 5, priceExcludingVatMinor: 125, priceMinor: 151 },
      ],
      vatRate: 21,
    });
    const reached = result.get(selection(2).variantId);
    expect(reached).toMatchObject({ priceExcludingVatMinor: 125, priceMinor: 151 });
    expect(reached).not.toHaveProperty("originalPriceMinor");
  });
  it("keeps the portal claim before discount, replaces public breaks for a group and discounts eligible breaks once", async () => {
    answer = () =>
      page([{ ...price(1), group: { netAmount: "1.05", priceGroupId } }, price(2), price(3)], 1000);
    const result = await storefrontRuntime.runPromise(
      readOwnerPrices({
        customer,
        market,
        variants: [
          { ...variant(1), discountsExcluded: false },
          { ...variant(2, 5), discountsExcluded: false },
          variant(3),
        ],
      }),
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]?.customer).toBe(true);
    expect(network.requests.at(-1)?.headers.get("ontos-customer-session")).toBe(
      "commerce-portal.session_token=fixture",
    );
    const one = result.get(selection(1).variantId);
    expect(one).toMatchObject({
      customerPrice: {
        basePriceExcludingVatMinor: 150,
        basePriceMinor: 182,
        catalogVariantId: selection(1).variantId,
        dealerDiscountBps: 1000,
        groupNetMinor: 105,
        netMinor: 95,
        priceGroupId,
      },
      priceMinor: 115,
      priceTiers: [
        {
          beforeDiscountMinor: 105,
          minimumQuantity: 1,
          priceExcludingVatMinor: 95,
          priceMinor: 115,
        },
      ],
    });
    expect(one).not.toHaveProperty("originalPriceMinor");
    expect(result.get(selection(2).variantId)).toMatchObject({
      priceExcludingVatMinor: 113,
      priceMinor: 137,
      priceTiers: [
        { beforeDiscountMinor: 150, priceExcludingVatMinor: 135 },
        { beforeDiscountMinor: 125, priceExcludingVatMinor: 113 },
      ],
    });
    expect(result.get(selection(3).variantId)).not.toHaveProperty("customerPrice");
  });
  it("never turns missing, zero, imprecise, unsafe or untaxed-unverified amounts into a numeric price", async () => {
    const { taxInclusive: omitted, ...withoutTax } = price(5).display;
    expect(omitted).toBeDefined();
    answer = () =>
      page([
        { ...selection(1), outcome: "NO_PRICE" },
        { ...price(2), baseNetAmount: "0" },
        { ...price(3), baseNetAmount: "0.364" },
        { ...price(4), baseNetAmount: "90071992547409.92" },
        { ...price(5), display: withoutTax },
        { ...price(6), tiers: [{ netAmount: "1.111", thresholdQuantity: "5" }] },
        {
          ...price(7),
          display: { ...price(7).display, taxInclusive: { amount: "1.82", currencyCode } },
        },
        { ...selection(8), outcome: "UNAVAILABLE" },
      ]);
    const result = await storefrontRuntime.runPromise(
      readOwnerPrices({
        market,
        variants: Array.from({ length: 8 }, (_, index) => variant(index + 1)),
      }),
    );
    expect([...result.values()]).toStrictEqual(
      Array.from({ length: 8 }, (_, index) => ({
        currency: "CZK",
        priceTiers: [],
        priceUnavailableReason: index === 1 ? "zero-price" : "missing-price",
      })),
    );
  });
  it("reads a 144-variant product in five pages", async () => {
    answer = ({ items }) => page(items.map((item) => ({ ...item, outcome: "NO_PRICE" })));
    const variants = Array.from({ length: 144 }, (_, i) => variant(i));
    const result = await storefrontRuntime.runPromise(readOwnerPrices({ market, variants }));
    expect(result.size).toBe(144);
    expect(asked.map(({ items }) => items.length).toSorted((a, b) => b - a)).toEqual([
      30, 30, 30, 30, 24,
    ]);
  });
  it("keeps non-payer gross, rejects mixed identities, currencies, missing portal proofs and rate changes across pages", async () => {
    answer = () =>
      page([
        {
          ...price(1),
          display: { ...price(1).display, taxInclusive: { amount: "1.5", currencyCode } },
        },
      ]);
    const resolved = await storefrontRuntime.runPromise(
      readOwnerPrices({ market, variants: [variant(1)] }),
    );
    expect(resolved.get(selection(1).variantId)).toMatchObject({ priceMinor: 150, vatRate: 0 });
    const read = () =>
      storefrontRuntime.runPromiseExit(readOwnerPrices({ market, variants: [variant(1)] }));
    answer = () => page([price(2)]);
    expect(Exit.isFailure(await read())).toBe(true);
    answer = () => Response.json({ currencyCode: "EUR", items: [price(1)], marketId });
    expect(Exit.isFailure(await read())).toBe(true);
    answer = () => page([price(1)]);
    expect(
      Exit.isFailure(
        await storefrontRuntime.runPromiseExit(
          readOwnerPrices({ customer, market, variants: [variant(1)] }),
        ),
      ),
    ).toBe(true);
    answer = ({ items }) =>
      page(
        items.map((item) => ({ ...item, outcome: "NO_PRICE" })),
        items.length,
      );
    expect(
      Exit.isFailure(
        await storefrontRuntime.runPromiseExit(
          readOwnerPrices({
            customer,
            market,
            variants: Array.from({ length: 31 }, (_, i) => variant(i)),
          }),
        ),
      ),
    ).toBe(true);
    expect(
      asked
        .slice(-2)
        .map(({ items }) => items.length)
        .toSorted((a, b) => b - a),
    ).toEqual([30, 1]);
  });
});
