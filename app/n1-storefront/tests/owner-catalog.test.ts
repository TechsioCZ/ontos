import { expect } from "@rstest/core";
import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { it } from "effect-rstest";
import {
  STOREFRONT_PRICE_PAGE_MAXIMUM,
  StorefrontProductGroupsQuestionSchema,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { StorefrontReadUnavailable } from "../src/ontos/gateway";
import { canonicalProduct } from "../src/ontos/owner-catalog-address";
import { comparison } from "../src/ontos/owner-catalog-compare";
import { readOwnerCatalog } from "../src/ontos/owner-catalog";
import { storefrontClient, TOKEN_PATH, tokenAnswer } from "./support/owner-relay";

const config = {
  ...storefrontClient,
  appId: "n1-storefront",
  legalEntityId: "71000000-0000-4000-8000-000000000099",
  shellUrl: "https://shell.example",
  tenantId: "70000000-0000-4000-8000-000000000099",
};
const marketId = "71000000-0000-4000-8000-000000000001";
const productId = "71000000-0000-4000-8000-000000000002";
const unitId = "71000000-0000-4000-8000-000000000003";
const categoryId = "71000000-0000-4000-8000-000000000004";
const assetId = "71000000-0000-4000-8000-000000000005";
const groupId = "n1-legacy-product";
const slug = "panska-bunda-spyder-vyper-jacket";
const currencyCode = "CZK";
const instant = "2026-01-01T00:00:00Z";
const selection = Schema.Struct({
  productId: Schema.String,
  unitId: Schema.String,
  variantId: Schema.String,
});
const scenario = (
  count: number,
  wrongMarket = false,
  listing = false,
  language = "cs",
  revisionChange = false,
) => {
  const variants = Array.from({ length: count }, (_, index) => ({
    name: `size ${index}`,
    sku: `n${index}`,
    unit: { label: "ks", unitId },
    variantId: `72000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  }));
  const batches: number[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    const { pathname } = new URL(request.url);
    if (pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    if (pathname.endsWith("/markets")) {
      return Response.json({
        channel: "B2C",
        markets: [
          {
            currencyCode,
            locales: { primary: "cs", supported: ["cs", "en"] },
            marketCode: "CZ",
            marketId,
            sellingLegalEntityId: config.legalEntityId,
            state: "ACTIVE",
            validity: { from: instant },
          },
        ],
      });
    }
    if (pathname.endsWith("/product-groups")) {
      const body = Schema.decodeUnknownSync(StorefrontProductGroupsQuestionSchema)(
        await request.json(),
      );
      expect(body.selector).toEqual(
        listing ? { limit: 24, operation: "PAGE" } : { operation: "SLUG", slug },
      );
      const start = body.cursor === undefined ? 0 : Number(body.cursor);
      const members = variants.slice(start, start + 24).map(({ unit, variantId }, i) => ({
        imageAssetIds: [assetId],
        memberId: count === 1 ? groupId : `v-${i + start}`,
        productId,
        unit,
        variantId,
      }));
      return Response.json({
        categories: [],
        groups: [
          {
            categoryIds: [categoryId],
            groupId,
            members,
            name: "Čaj",
            revision: start > 0 && revisionChange ? 2 : 1,
            slug,
          },
        ],
        locale: "cs",
        marketId,
        nextCursor: count > start + 24 ? String(start + 24) : undefined,
      });
    }
    if (pathname.endsWith("/contents/n1-product")) {
      if (language === "en") {
        expect(new URL(request.url).searchParams.get("language")).toBe("cs");
        const subject = {
          moduleId: "commerce.catalog",
          resourceId: variants[0]?.variantId,
          resourceType: "commerce.catalog.variant",
          tenantId: config.tenantId,
        };
        const block = {
          blockId: "specifications",
          columns: [
            { key: "value", subjects: [] },
            { key: "attributes", subjects: [] },
          ],
          rows: [
            {
              cells: { value: [{ text: "60", type: "text" }] },
              label: "Hmotnost",
              rowId: "weight",
              subjects: [],
              unit: "g",
            },
            {
              cells: {
                attributes: [{ text: "XL", type: "text" }],
                value: [{ text: "Zelená", type: "text" }],
              },
              label: "Barva",
              rowId: "colour",
              subject,
              subjects: [subject],
            },
          ],
          subjects: [],
          type: "comparisonTable",
        };
        return Response.json({
          blocks: [block],
          changePosition: 1,
          contentId: assetId,
          dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
          kind: "MARKETING_COPY",
          language: "cs",
          revisionId: assetId,
          seo: {
            entries: [
              { field: "title", subjects: [], text: "Zelený čaj" },
              { field: "description", subjects: [], text: "Čerstvý" },
            ],
          },
          subject: { productId },
          title: "Čaj",
          useKey: "n1-product",
          variantId: assetId,
        });
      }
      return Response.json({ code: "CONTENT_NOT_FOUND" }, { status: 404 });
    }
    if (pathname.endsWith("/price")) {
      expect(new URL(request.url).searchParams.get("quantity")).toBe("5");
      return Response.json({
        channel: "B2C",
        notices: [],
        price: {
          amount: "400",
          authority: "DISPLAY_ONLY",
          currencyCode,
          evaluatedAt: instant,
          outcome: "PRICED",
          quantity: "5",
          taxBasis: "PRE_TAX",
          taxInclusive: { amount: "484", currencyCode },
          unitId,
          variantId: variants[0]?.variantId,
        },
        productId,
        provenance: {
          price: "commerce.pricing.api.current-pricing-decision",
          visibility: "commerce.assortment.api.storefront-product-visibility",
        },
        visibilityContext: "PUBLIC",
      });
    }
    if (pathname.endsWith("/catalog-reads/product-facts")) {
      expect(await request.json()).toEqual({ locale: "cs", marketId, productIds: [productId] });
      return Response.json({
        categories: [{ categoryId, name: "Čaje" }],
        items: [
          { categoryIds: [categoryId], imageAssetIds: [assetId], name: "Čaj", productId, variants },
        ],
        locale: "cs",
        marketId,
      });
    }
    const { items } = Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(selection) }))(
      await request.json(),
    );
    if (pathname.endsWith("/catalog-reads/prices")) {
      batches.push(items.length);
      return Response.json({
        currencyCode,
        items: items.map((item, index) => ({
          ...item,
          baseNetAmount: "100",
          display: {
            amount: "100",
            authority: "DISPLAY_ONLY",
            currencyCode,
            evaluatedAt: instant,
            outcome: "PRICED",
            quantity: "1",
            taxBasis: "PRE_TAX",
            taxInclusive: index === 0 ? { amount: "121", currencyCode } : undefined,
            unitId,
            variantId: item.variantId,
          },
          outcome: "PRICED",
          tiers:
            item.variantId === variants[0]?.variantId
              ? [{ netAmount: "80", thresholdQuantity: "5" }]
              : [],
        })),
        marketId: wrongMarket ? productId : marketId,
      });
    }
    expect(pathname.endsWith("/catalog-reads/stock")).toBe(true);
    return Response.json({
      items: items.map((item, index) => ({
        ...item,
        ...(index === 0 ? { amount: "2", state: "IN_STOCK" } : { state: "UNKNOWN" }),
      })),
      marketId,
    });
  };
  return {
    batches,
    program: readOwnerCatalog(config, language, listing ? {} : { slug }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    ),
  };
};

it.layer(FetchHttpClient.layer)("N1 published Catalog", (suite) => {
  it("only accepts an exact host-bound canonical product redirect", () => {
    const host = "store.example";
    const input = { host, language: "en", slug: "old" };
    const answer = {
      canonicalUrl: `https://${host}/en/produkt/new`,
      disposition: "PERMANENT" as const,
      host,
      language: "en",
      path: "/en/produkt/new",
    };
    expect(canonicalProduct(input, answer)).toEqual({
      disposition: "PERMANENT",
      path: "/en/produkt/new",
      slug: "new",
    });
    expect(canonicalProduct(input, { ...answer, host: "other.example" })).toBeNull();
    expect(canonicalProduct(input, { ...answer, disposition: "CANONICAL" })).toBeNull();
    expect(canonicalProduct({ ...input, slug: "new" }, answer)).toBeNull();
  });
  suite.effect("projects exact owner amounts, category and governed image", () =>
    Effect.gen(function* read() {
      const result = yield* scenario(1, false, true).program;
      expect(result.categories).toMatchObject([{ id: categoryId, name: "Čaje", parentId: null }]);
      expect(result.products).toMatchObject([
        {
          id: groupId,
          image: `/obrazky/${productId}/${assetId}`,
          priceExcludingVatMinor: 10_000,
          priceMinor: 12_100,
          slug,
          stock: "available",
          stockQuantity: 2,
          variantCount: 0,
        },
      ]);
    }),
  );
  suite.effect(
    "batches variants and never substitutes net for gross or zero for unknown stock",
    () =>
      Effect.gen(function* read() {
        const { batches, program } = scenario(STOREFRONT_PRICE_PAGE_MAXIMUM + 1);
        const { details } = yield* program;
        expect(batches.toSorted((a, b) => a - b)).toEqual([1, STOREFRONT_PRICE_PAGE_MAXIMUM]);
        expect(details[0]?.variants).toHaveLength(STOREFRONT_PRICE_PAGE_MAXIMUM + 1);
        expect(details[0]?.variants[0]).toMatchObject({
          id: "v-0",
          priceTiers: [{ minimumQuantity: 5, priceMinor: 9680 }],
        });
        expect(details[0]?.variants[1]).toMatchObject({
          priceExcludingVatMinor: 10_000,
          priceMinor: null,
          stock: "unknown",
          stockQuantity: null,
        });
      }),
  );
  suite.effect("refuses another market's quote", () =>
    Effect.gen(function* read() {
      const refusal = yield* Effect.flip(scenario(1, true).program);
      expect(refusal).toBeInstanceOf(StorefrontReadUnavailable);
      expect(refusal).toMatchObject({ reason: "contract" });
    }),
  );

  suite.effect(
    "resolves the English URL to the same Czech group and keeps variant specs off the product",
    () =>
      Effect.gen(function* read() {
        const { details } = yield* scenario(2, false, false, "en").program;
        expect(details[0]).toMatchObject({
          parameters: [{ label: "Hmotnost", unit: "g", value: "60" }],
          seoDescription: "Čerstvý",
          seoTitle: "Zelený čaj",
          slug,
        });
        expect(details[0]?.variants[0]).toMatchObject({
          attributes: "XL",
          parameters: [{ label: "Barva", unit: "", value: "Zelená" }],
        });
        expect(details[0]?.variants[1]?.parameters).toEqual([]);
      }),
  );
  suite.effect("rejects fragments that no longer describe the same listing revision", () =>
    Effect.gen(function* changed() {
      const refusal = yield* Effect.flip(scenario(25, false, false, "cs", true).program);
      expect(refusal).toBeInstanceOf(StorefrontReadUnavailable);
      expect(refusal).toMatchObject({ reason: "contract" });
    }),
  );
  suite.effect(
    "counts each missing URL and member, and limits examples without truncating counts",
    () =>
      Effect.gen(function* discrepancies() {
        const {
          details: [product],
        } = yield* scenario(2).program;
        const diff = comparison();
        for (let i = 0; i < 5; i += 1) {
          diff.detail({ ...product, id: `lost-${i}` });
        }
        diff.detail(product, { ...product, variants: product.variants.slice(1) });
        const report = diff.report();
        expect(report).toMatchObject({
          differences: {
            address: { count: 5 },
            addressTarget: { count: 5 },
            memberOrder: { count: 1 },
            missingMember: { count: 1 },
          },
          equal: false,
        });
        expect(report.differences.address.examples.map((item) => item.id)).toEqual([
          "lost-0",
          "lost-1",
          "lost-2",
        ]);
      }),
  );
});
