import { activeMarketCatalog } from "../support/active-market-catalog";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { parseStoredCart } from "@/features/cart/cart-storage";
import { isCartQuote } from "@/ontos/cart-quote";
import type { CartLine } from "@/features/cart/cart-state";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { quoteCart } from "@/ontos/quote";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { testMarket } from "../support/market-fixture";
import { ownerDouble, relayedCalls, stubStorefrontClient } from "../support/owner-relay";

const variant = (id: string, sku: string) => ({
  active: true,
  availability: "IN_STOCK",
  grossPriceMinor: 121,
  id,
  minimumQuantity: 1,
  name: id,
  priceMinor: 100,
  sku,
  stockOnHand: 1000,
});
const group = {
  active: true,
  availability: "IN_STOCK",
  id: "p",
  lengthMm: 2500,
  name: "Vruty",
  slug: "vruty",
  variantRecords: [
    variant("v", "100084A0040035"),
    variant("w", "W-1"),
    { ...variant("own", "W-2"), lengthMm: 1000 },
    { ...variant("bar", "W-3"), sourceUnit: "m" },
    { ...variant("lanko", "W-4"), sourceUnit: "m" },
  ],
  variantSummary: { count: 5, minGrossPriceMinor: 121, stockOnHand: 2000, units: ["ks"] },
  vatRate: 21,
};
const solo = {
  active: true,
  availability: "IN_STOCK",
  currentPriceMinor: 100,
  grossPriceMinor: 121,
  id: "s",
  name: "Solo",
  sku: "10091200240100",
  slug: "solo",
  stockOnHand: 10,
  variantSummary: { count: 0, units: [] },
  vatRate: 21,
};
const line = (
  productId: string,
  variantId?: string,
  extra?: Pick<CartLine, "lengthMm" | "unitWeightKg" | "parcelWeightGrams">,
): CartLine => {
  const snapshot: CartLine = {
    imageAlt: "",
    imageSrc: "",
    minimumQuantity: 1,
    name: productId,
    priceExcludingVatMinor: 100,
    priceMinor: 121,
    productId,
    quantity: 2,
    sku: "",
    slug: productId,
    stockCount: 1000,
    unit: "ks",
    vatRate: 21,
    ...extra,
  };
  if (variantId !== undefined) {
    snapshot.variantId = variantId;
  }
  return snapshot;
};

let network: Awaited<ReturnType<typeof serveHttp>>;
let context: ReturnType<typeof nextRequest>;
const actionPath = "/merchandise/actions/place-storefront-order";

beforeEach(async () => {
  network = await serveHttp(
    ownerDouble((owner) => {
      if (
        owner.owner === "commerce-market-catalog" &&
        owner.readName === "current-market-catalog"
      ) {
        return Response.json(activeMarketCatalog);
      }
      if (owner.owner === "merchandise" && owner.readName === "records") {
        return Response.json({
          market: {
            configured: true,
            currency: testMarket.currency,
            marketId: testMarket.marketId,
          },
          products: [group, solo],
          revision: 1,
        });
      }
      if (owner.owner === "merchandise" && owner.path === actionPath) {
        return Response.json({
          storefrontOrder: { issues: [], outcome: "VALID", totalMinor: 726, totalVatMinor: 126 },
        });
      }
      return Response.json({ code: "unexpected_request" }, { status: 404 });
    }),
  );
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  context = nextRequest(`${network.origin}/api/ontos/cart`, {
    headers: { [MARKET_LOCALE_HEADER]: "cs" },
  });
});

afterEach(async () => {
  try {
    await context.close();
  } finally {
    try {
      await network.close();
    } finally {
      rstest.unstubAllEnvs();
    }
  }
});

describe("server cart quote weights", () => {
  it("refreshes kg per sales unit from the projected variant or variant-less product", async () => {
    const quote = await context.run(() =>
      quoteCart({
        lines: [line("p", "v"), line("p", "w", { unitWeightKg: 9 }), line("s")],
        version: 3,
      }),
    );
    expect(quote.issues).toEqual([]);
    expect(quote.canCheckout).toBe(true);
    expect(quote.cart.lines.map((l) => l.unitWeightKg)).toEqual([0.0034, undefined, 0.494]);
    // Weight never reaches the OntOS order command.
    await network.idle();
    const actionsSource = await relayedCalls(network.requests);
    const actions = actionsSource.filter((owner) => owner.path === actionPath);
    expect(actions).toHaveLength(1);
    expect(JSON.stringify(actions[0]?.query)).not.toContain("unitWeightKg");
  });

  it("never admits a browser or display-index weight as a measured shipping weight", async () => {
    const quote = await context.run(() =>
      quoteCart({
        lines: [
          line("p", "v", { parcelWeightGrams: 1 }),
          line("s", undefined, { parcelWeightGrams: 2 }),
        ],
        version: 3,
      }),
    );
    expect(quote.canCheckout).toBe(true);
    expect(quote.cart.lines.map(({ unitWeightKg }) => unitWeightKg)).toEqual([0.0034, 0.494]);
    for (const item of quote.cart.lines) {
      expect(item).not.toHaveProperty("parcelWeightGrams");
    }
  });

  it("replaces forged lengths with the parent length and leaves unknown lengths absent", async () => {
    const quote = await context.run(() =>
      quoteCart({
        lines: [
          line("p", "v", { lengthMm: 1 }),
          line("p", "w"),
          line("s", undefined, { lengthMm: 1 }),
        ],
        version: 3,
      }),
    );
    expect(quote.canCheckout).toBe(true);
    expect(quote.cart.lines.map((item) => item.lengthMm)).toEqual([2500, 2500, undefined]);
    expect(quote.cart.lines[2]).not.toHaveProperty("lengthMm");
    expect(isCartQuote(quote)).toBe(true);
    expect(parseStoredCart(JSON.stringify(quote.cart)).lines[0]?.lengthMm).toBe(2500);
    for (const lengthMm of [0, -1, Infinity, Number.NaN]) {
      const cart = { lines: [{ ...line("s"), lengthMm }], version: 3 };
      expect(isCartQuote({ ...quote, cart })).toBe(false);
      expect(parseStoredCart(JSON.stringify(cart)).lines[0]?.lengthMm).toBeUndefined();
    }
  });

  it("measures a variant by its own length and uncut metres as one piece", async () => {
    const quote = await context.run(() =>
      quoteCart({
        lines: [
          line("p", "own"),
          { ...line("p", "bar"), quantity: 1.1 },
          { ...line("p", "lanko"), quantity: 3 },
        ],
        version: 3,
      }),
    );
    expect(quote.cart.lines.map((item) => item.lengthMm)).toEqual([1000, 1100, 2500]);
  });

  it("is stable: a refreshed cart quotes to the same cart (no revalidation loop)", async () => {
    const first = await context.run(() =>
      quoteCart({ lines: [line("p", "v"), line("s")], version: 3 }),
    );
    expect(first.issues).toEqual([]);
    expect(first.canCheckout).toBe(true);
    const second = await context.run(() => quoteCart(first.cart));
    expect(second.issues).toEqual([]);
    expect(second.canCheckout).toBe(true);
    expect(JSON.stringify(second.cart)).toBe(JSON.stringify(first.cart));
  });
});
