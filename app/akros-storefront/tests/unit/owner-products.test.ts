import { StorefrontProductFactsQuestionSchema } from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { storefrontRuntime } from "@/ontos/runtime";
import { Exit, Predicate, Schema } from "effect";
import { inChannel } from "@/ontos/channel";
import {
  readOwnerProductBySlug,
  readOwnerProducts,
  readOwnerProductsByIds,
} from "@/ontos/owner-products";
import { browserAt, serveHttp } from "../support/http";
import { stubStorefrontClient, tokenAnswer } from "../support/owner-relay";

const marketId = "11111111-1111-4111-8111-111111111111";
const sellingLegalEntityId = "11111111-1111-4111-8111-111111111112";
const locale = "cs-CZ";
const market = { formatLocale: locale, locale: "cs", marketId };
const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const productId = id(1);
const variantId = id(2);
const unitId = id(3);
const categoryId = id(4);
const host = "shop.example";
const path = "/cs/produkt/kladivo";
const url = `https://${host}${path}`;
const item = {
  categoryIds: [categoryId],
  description: "První.\n\nDruhý.",
  imageAssetIds: [id(6), id(7)],
  name: "Kladivo",
  productId,
  url,
  variants: [{ name: "Velké", sku: "KL-1", unit: { label: "ks", unitId }, variantId }],
};
const answer = {
  categories: [
    { categoryId, name: "Kladiva", parentId: id(5) },
    { categoryId: id(5), name: "Nářadí" },
  ],
  items: [item],
  locale,
  marketId,
};
const root = "/commerce-storefront-api-api/storefront/v1";
let network: Awaited<ReturnType<typeof serveHttp>>;
let batches: (readonly string[])[];
let facts: (ids: readonly string[]) => Response;
let owner: (request: Request) => Promise<Response> | Response;
beforeEach(async () => {
  batches = [];
  facts = () => Response.json(answer);
  owner = () => new Response(null, { status: 404 });
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/shell-super-app-api/auth/oauth2/token") {
      return tokenAnswer();
    }
    if (pathname === `${root}/catalog-reads/product-facts` && request.method === "POST") {
      const question = Schema.decodeUnknownSync(StorefrontProductFactsQuestionSchema)(
        await request.json(),
        { onExcessProperty: "error" },
      );
      expect(question).toMatchObject({ locale, marketId });
      batches.push(question.productIds);
      return facts(question.productIds);
    }
    return await owner(request);
  });
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", sellingLegalEntityId);
  stubStorefrontClient();
});
afterEach(async () => {
  rstest.unstubAllEnvs();
  await network.close();
});

describe("B2C Catalog facts", () => {
  it("joins the disclosed page to category paths, units and assigned images without inventing sales terms", async () => {
    owner = (request) => {
      const list = new URL(request.url);
      expect(list.pathname).toBe(`${root}/products`);
      expect(Object.fromEntries(list.searchParams)).toEqual({
        cursor: "before",
        limit: "2",
        locale,
        marketId,
      });
      return Response.json({
        channel: "B2C",
        items: [productId, id(12)].map((key) => ({
          locale,
          name: "Kladivo",
          notices: [],
          productId: key,
        })),
        listing: "NOT_EXHAUSTIVE",
        nextCursor: "after",
        visibilityContext: "PUBLIC",
      });
    };
    const page = await storefrontRuntime.runPromise(
      readOwnerProducts(market, { cursor: "before", limit: 2 }),
    );
    expect(batches).toEqual([[productId, id(12)]]);
    expect(page.nextCursor).toBe("after");
    expect(page.categories).toEqual([
      { hasChildren: false, id: categoryId, name: "Kladiva", parentId: id(5) },
      { hasChildren: true, id: id(5), name: "Nářadí", parentId: null },
    ]);
    expect(page.products).toHaveLength(1);
    expect(page.products[0]).toMatchObject({
      catalogProductId: productId,
      catalogVariantId: variantId,
      categoryId,
      detail: {
        descriptionParagraphs: ["První.", "Druhý."],
        variants: [{ id: variantId, productId, sku: "KL-1", unit: "ks", unitId, variantId }],
      },
      id: productId,
      imageSrc: `/novinky-z-erp/obrazky/${productId}/${id(6)}`,
      secondaryImageSrc: `/novinky-z-erp/obrazky/${productId}/${id(7)}`,
      slug: "kladivo",
    });
    expect(page.products[0]).not.toHaveProperty("minimumQuantity");
  });
  it("keeps Search's exact selection, category filter, ordering and cursor", async () => {
    owner = async (request) => {
      expect(new URL(request.url).pathname).toBe(`${root}/product-searches`);
      expect(await request.json()).toEqual({
        filters: { categoryIds: [categoryId] },
        limit: 24,
        locale,
        query: "KL-1",
        sort: "RELEVANCE",
      });
      return Response.json({
        items: [
          {
            exactTarget: { kind: "variant", variantId },
            link: { reason: "NO_ROUTE", state: "unavailable" },
            matches: [],
            name: item.name,
            productId,
          },
        ],
        nextCursor: "more",
        sort: "RELEVANCE",
        state: "results",
      });
    };
    const page = await storefrontRuntime.runPromise(
      readOwnerProducts(market, { categoryIds: [categoryId], query: " KL-1 ", sort: "RELEVANCE" }),
    );
    expect(page.products[0]?.exactTarget).toEqual({ kind: "variant", variantId });
    expect(page.nextCursor).toBe("more");
  });
  it("resolves the encoded public path and uses only disclosed axis labels and alternate paths", async () => {
    facts = () =>
      Response.json({
        ...answer,
        items: [{ ...item, variants: [...item.variants, { variantId: id(8) }] }],
      });
    owner = (request) => {
      const detail = new URL(request.url);
      expect(detail.pathname).toBe(`${root}/products/${encodeURIComponent(path)}`);
      expect(Object.fromEntries(detail.searchParams)).toEqual({
        host,
        marketId,
        sellingLegalEntityId,
      });
      const axisId = id(9);
      const keys = ["a".repeat(64), "b".repeat(64)];
      return Response.json({
        _tag: "FOUND",
        alternates: {
          entries: [{ host, language: "en", path: "/en/product/hammer" }],
          revision: 1,
          status: "COMPLETE",
        },
        canonicalUrl: url,
        catalogLocale: locale,
        context: {
          channel: "B2C",
          choices: [],
          market: { marketId, selectionSource: "EXPLICIT", sellingLegalEntityId },
          status: "RESOLVED",
        },
        disposition: "CANONICAL",
        host,
        hostRevision: 1,
        indexable: true,
        language: "cs",
        path,
        product: {
          channel: "B2C",
          locale,
          name: item.name,
          notices: [],
          productId,
          provenance: {
            product: "commerce.catalog.api.customer-product-detail",
            visibility: "commerce.assortment.api.storefront-product-visibility",
          },
          variantAxes: [
            {
              axisId,
              label: "Délka",
              values: keys.map((key, index) => ({
                items: [
                  { amount: String(index + 1), kind: "measurement", unitId, unitLabel: "mm" },
                ],
                key,
              })),
            },
          ],
          variants: [variantId, id(8)].map((key, index) => ({
            axisValues: [{ axisId, key: keys[index] }],
            variantId: key,
          })),
          visibilityContext: "PUBLIC",
        },
        revision: 1,
      });
    };
    const page = await storefrontRuntime.runPromise(
      readOwnerProductBySlug(market, host, "kladivo"),
    );
    expect(Predicate.isTagged(page, "FOUND")).toBe(true);
    expect(page).toMatchObject({
      product: {
        alternateSlugs: { cs: "kladivo", en: "hammer" },
        detail: {
          variants: [
            { parameters: [{ label: "Délka", unit: "mm", value: "1" }] },
            { parameters: [{ label: "Délka", unit: "mm", value: "2" }] },
          ],
        },
      },
    });
  });
  it("batches unique ids and refuses a crossed response or a company request", async () => {
    const ids = Array.from({ length: 25 }, (_, index) => id(index));
    facts = (keys) =>
      Response.json({
        categories: [],
        items: keys.map((key) => ({
          categoryIds: [],
          imageAssetIds: [],
          name: "Product",
          productId: key,
          variants: [],
        })),
        locale,
        marketId,
      });
    const page = await storefrontRuntime.runPromise(
      readOwnerProductsByIds(market, [...ids, productId]),
    );
    expect(page.products.map((product) => product.id)).toEqual(ids);
    expect(batches.map((batch) => batch.length)).toEqual([24, 1]);
    facts = () => Response.json(answer);
    expect(
      Exit.isFailure(
        await storefrontRuntime.runPromiseExit(readOwnerProductsByIds(market, [id(99)])),
      ),
    ).toBe(true);
    const business = await inChannel("B2B", () =>
      storefrontRuntime.runPromiseExit(readOwnerProducts(market)),
    );
    expect(Exit.isFailure(business)).toBe(true);
    expect(batches).toHaveLength(3);
  });
});
