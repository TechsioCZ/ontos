import { StorefrontCatalogStockQuestionSchema } from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import type { StorefrontCatalogStockQuestion } from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { storefrontRuntime } from "@/ontos/runtime";
import { Exit, Schema } from "effect";
import { inChannel } from "@/ontos/channel";
import { readOwnerStock } from "@/ontos/owner-stock";
import { browserAt, serveHttp } from "../support/http";
import { stubStorefrontClient, tokenAnswer } from "../support/owner-relay";

const marketId = "11111111-1111-4111-8111-111111111111";
const productId = "22222222-2222-4222-8222-222222222222";
const unitId = "33333333-3333-4333-8333-333333333333";
const selection = (id: number) => ({
  productId,
  unitId,
  variantId: `44444444-4444-4444-8444-${String(id).padStart(12, "0")}`,
});
const variant = (id: number, firstOrderableQuantity = 1) => ({
  ...selection(id),
  firstOrderableQuantity,
});
let network: Awaited<ReturnType<typeof serveHttp>>;
let asked: StorefrontCatalogStockQuestion[];
let respond: (question: StorefrontCatalogStockQuestion) => Response;

beforeEach(async () => {
  asked = [];
  respond = ({ items }) =>
    Response.json({ items: items.map((item) => ({ ...item, state: "UNKNOWN" })), marketId });
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/shell-super-app-api/auth/oauth2/token") {
      return tokenAnswer();
    }
    if (
      path !== "/commerce-storefront-api-api/storefront/v1/catalog-reads/stock" ||
      request.method !== "POST"
    ) {
      return new Response(null, { status: 404 });
    }
    const body = Schema.decodeUnknownSync(StorefrontCatalogStockQuestionSchema)(
      await request.json(),
      { onExcessProperty: "error" },
    );
    asked.push(body);
    return respond(body);
  });
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
});
afterEach(async () => {
  rstest.unstubAllEnvs();
  await network.close();
});

describe("stock of exact Catalog selections", () => {
  it("keeps a reusable amount, an actual zero, less than a package and unknown distinct in one read", async () => {
    respond = () =>
      Response.json({
        items: [
          { ...selection(1), amount: "12.375", state: "IN_STOCK" },
          { ...selection(2), amount: "0", state: "OUT_OF_STOCK" },
          { ...selection(3), amount: "6", state: "IN_STOCK" },
          { ...selection(4), state: "UNKNOWN" },
        ],
        marketId,
      });
    const result = await storefrontRuntime.runPromise(
      readOwnerStock(marketId, [variant(1), variant(2), variant(3, 10), variant(4), variant(1)]),
    );
    expect(asked).toStrictEqual([{ items: [1, 2, 3, 4].map(selection), marketId }]);
    expect([...result.values()]).toStrictEqual([
      { availabilityUnknown: false, stockCount: 12.375 },
      { availabilityUnknown: false, stockCount: 0 },
      {
        availabilityUnknown: false,
        belowPackage: { firstOrderableQuantity: 10, stockOnHand: 6 },
        stockCount: 0,
      },
      { availabilityUnknown: true },
    ]);
  });
  it("does not round a decimal up to the minimum or accept in-stock with zero", async () => {
    respond = () =>
      Response.json({
        items: [
          { ...selection(1), amount: "999999999.999999999", state: "IN_STOCK" },
          { ...selection(2), amount: "0", state: "IN_STOCK" },
        ],
        marketId,
      });
    const result = await storefrontRuntime.runPromise(
      readOwnerStock(marketId, [variant(1), variant(2)]),
    );
    expect([...result.values()]).toStrictEqual([
      { availabilityUnknown: true },
      { availabilityUnknown: true },
    ]);
  });
  it("rejects swapped Units, incomplete pages and conflicting selections instead of filling stock", async () => {
    const read = () =>
      storefrontRuntime.runPromiseExit(readOwnerStock(marketId, [variant(1), variant(2)]));
    respond = ({ items }) =>
      Response.json({
        items: items.map((item) => ({ ...item, amount: "1", state: "IN_STOCK", unitId: marketId })),
        marketId,
      });
    expect(Exit.isFailure(await read())).toBe(true);
    respond = () => Response.json({ items: [{ ...selection(1), state: "UNKNOWN" }], marketId });
    expect(Exit.isFailure(await read())).toBe(true);
    const conflict = readOwnerStock(marketId, [variant(1), { ...variant(1), unitId: marketId }]);
    expect(Exit.isFailure(await storefrontRuntime.runPromiseExit(conflict))).toBe(true);
    expect(asked).toHaveLength(2);
  });
  it("never borrows B2C stock for a business channel and batches by the published set limit", async () => {
    const business = await inChannel("B2B", () =>
      storefrontRuntime.runPromise(readOwnerStock(marketId, [variant(1)])),
    );
    expect(business.get(selection(1).variantId)).toStrictEqual({ availabilityUnknown: true });
    const empty = await storefrontRuntime.runPromise(readOwnerStock(marketId, []));
    expect(empty.size).toBe(0);
    expect(asked).toHaveLength(0);
    const page = await storefrontRuntime.runPromise(
      readOwnerStock(
        marketId,
        Array.from({ length: 31 }, (_, index) => variant(index)),
      ),
    );
    expect(asked.map(({ items }) => items.length)).toStrictEqual([30, 1]);
    expect(page.size).toBe(31);
  });
});
