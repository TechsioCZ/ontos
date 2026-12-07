import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CartLine } from "@/features/cart/cart-state";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { quoteCart } from "@/ontos/quote";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";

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
  name: "Vruty",
  slug: "vruty",
  variantRecords: [variant("v", "100084A0040035"), variant("w", "W-1")],
  variantSummary: { count: 2, minGrossPriceMinor: 121, stockOnHand: 2000, units: ["ks"] },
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
  extra?: Pick<CartLine, "unitWeightKg">,
): CartLine => {
  const snapshot: CartLine = {
    imageAlt: "",
    imageSrc: "",
    minimumQuantity: 1,
    name: productId,
    priceMinor: 121,
    productId,
    quantity: 2,
    sku: "",
    slug: productId,
    stockCount: 1000,
    unit: "ks",
    ...extra,
  };
  if (variantId !== undefined) {
    snapshot.variantId = variantId;
  }
  return snapshot;
};

let network: Awaited<ReturnType<typeof serveHttp>>;
let context: ReturnType<typeof nextRequest>;
const actionPath = "/shell-super-app-api/merchandise/merchandise/actions/place-storefront-order";

beforeEach(async () => {
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    const gatewayContext = {
      apiBaseUrl: "/shell-super-app-api/merchandise",
      compositionRevision: "a".repeat(64),
      expiresAt: Date.now() + 60_000,
      token: "quote-weight-assertion",
    };
    if (request.method === "POST" && path === "/shell-super-app-api/auth/api-key/gateway-read") {
      const body = await request.json();
      const headers = { "x-ontos-gateway-context": JSON.stringify(gatewayContext) };
      if (
        body.audience === "commerce-market-catalog" &&
        body.readName === "current-market-catalog"
      ) {
        return Response.json({ associations: [], markets: [] }, { headers });
      }
      if (body.audience === "merchandise" && body.readName === "records") {
        return Response.json({ products: [group, solo], revision: 1 }, { headers });
      }
    }
    if (request.method === "POST" && path === "/shell-super-app-api/auth/api-key/gateway-context") {
      return Response.json(gatewayContext);
    }
    if (request.method === "POST" && path === actionPath) {
      return Response.json({
        storefrontOrder: { issues: [], outcome: "VALID", totalMinor: 726, totalVatMinor: 126 },
      });
    }
    return Response.json({ code: "unexpected_request" }, { status: 404 });
  });
  browserAt(network.origin);
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  vi.stubEnv("ONTOS_AKROS_STOREFRONT_API_KEY", "quote-weight-test-key");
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
      vi.unstubAllEnvs();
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
    const actions = network.requests.filter(
      (request) => new URL(request.url).pathname === actionPath,
    );
    expect(actions).toHaveLength(1);
    const [action] = actions;
    expect(await action.text()).not.toContain("unitWeightKg");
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
