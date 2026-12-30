import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { Schema } from "effect";
import { cs } from "@/i18n/cs";
import { getCatalogPage } from "@/ontos/catalog-server";
import { toSearchGridItem } from "@/ontos/search-suggestions";
import { readSearchVariantMatches } from "@/ontos/search-variants";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";

// The results page reads the owner's search itself; the header answers from memory (ontos-suggestion-index.test.ts).
const offer = {
  availability: "IN_STOCK",
  currency: "CZK",
  displayPriceExcludingVatMinor: 207,
  grossPriceMinor: 254,
  id: "v2",
  imageSrc: "/storefront/variant.jpg",
  minimumQuantity: 2,
  name: "M8 x 20",
  packageQuantity: 10,
  priceMinor: 210,
  sku: "933A2M8",
  stockOnHand: 20,
  unit: "ks",
};
const { grossPriceMinor: _gross, ...offerWithoutGrossPrice } = offer;
type Offer = Partial<typeof offer>;
/** What an owner could answer, the malformed answers included. */
interface Evidence {
  readonly count?: number;
  readonly kind: string;
  readonly onlyVariant?: Offer;
  readonly variant?: Offer | Offer[];
  readonly variantIds?: string[];
}
const card = (id: string, count: number, searchMatch?: Evidence) => ({
  active: true,
  availability: "IN_STOCK",
  grossPriceMinor: 121,
  id,
  imageSrc: "/akros/products/product-02.jpg",
  name: "Šroub DIN 933 A2",
  published: true,
  sku: "933A2",
  slug: "sroub-din-933-a2",
  variantSummary: { count, minGrossPriceMinor: 121, stockOnHand: 40, units: ["ks"] },
  ...(searchMatch !== undefined && { searchMatch }),
});
const ownerQuery = Schema.decodeUnknownSync(
  Schema.Struct({
    view: Schema.Struct({ storefrontCatalog: Schema.JsonObject }),
  }),
);

let network: Awaited<ReturnType<typeof serveHttp>>;
let context: ReturnType<typeof nextRequest>;
let products: ReturnType<typeof card>[];
let productReads: Schema.JsonObject[];

beforeEach(async () => {
  products = [];
  productReads = [];
  network = await serveHttp(
    ownerDouble((owner) => {
      if (owner.owner === "commerce-market-catalog") {
        return Response.json(activeMarketCatalog);
      }
      const query = ownerQuery(owner.query).view.storefrontCatalog;
      if (query.mode === "categories") {
        return Response.json({ categories: [], market: catalogMarket, products: [], revision: 1 });
      }
      productReads.push(query);
      return Response.json({
        market: catalogMarket,
        page: 1,
        pageSize: 24,
        products,
        revision: 1,
        total: products.length,
      });
    }),
  );
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  context = nextRequest("http://localhost:3070/cs/vyhledavani", {
    headers: { "x-akros-market-locale": "cs" },
  });
});
afterEach(async () => {
  try {
    await context.close();
    await network.idle();
  } finally {
    await network.close();
    rstest.unstubAllEnvs();
  }
});

const results = async (q: string) =>
  await context.run(async () => await getCatalogPage({ page: 1, pageSize: 24, q }));

it("uses complete compact evidence for more than eight result groups, with no full reads", async () => {
  products = Array.from({ length: 12 }, (_, index) =>
    card(`p${index}`, 2, { kind: "single", variant: { ...offer, id: `leaf-${index}` } }),
  );
  const listing = await results("variants");
  const matches = await readSearchVariantMatches(listing.products, "variants");
  const grids = listing.products.map((product) =>
    toSearchGridItem(
      listing.model.toProductSummary(product),
      "variants",
      cs,
      matches.get(product.id),
    ),
  );
  expect(grids.map(({ variantId }) => variantId)).toEqual(
    Array.from({ length: 12 }, (_, index) => `leaf-${index}`),
  );
  for (const grid of grids) {
    expect(grid).toMatchObject({
      imageSrc: "/storefront/variant.jpg",
      priceExcludingVatMinor: 207,
      priceIsFrom: false,
      priceMinor: 254,
      stock: {
        kind: "quantity",
        minimumQuantity: 10,
        packageQuantity: 10,
        quantityStep: 10,
        status: "in-stock",
        stockCount: 20,
        unit: "ks",
      },
      variantLabel: "M8 x 20",
    });
  }
  expect(productReads).toEqual([
    {
      fields: "card",
      includeCategories: false,
      marketId: catalogMarket.marketId,
      page: 1,
      pageSize: 24,
      q: "variants",
      storefrontAppId: "akros-storefront",
    },
  ]);
});

it("keeps a group with one variant on its base detail unless the query names the variant", async () => {
  products = [card("p1", 1, { kind: "product", onlyVariant: offer })];
  const listing = await results("šroub");
  const matches = await readSearchVariantMatches(listing.products, "šroub");
  const grid = toSearchGridItem(
    listing.model.toProductSummary(listing.products[0]),
    "šroub",
    cs,
    matches.get("p1"),
  );
  expect(grid.variantId).toBeUndefined();
  expect(grid.detailHref).toBe("/produkt/sroub-din-933-a2");
  expect(grid.priceMinor).toBe(121);
});

const malformed: readonly Evidence[] = [
  { kind: "single", variant: { ...offer, currency: "EUR" } },
  { kind: "single", variant: { ...offer, currency: "ZZZ" } },
  { kind: "single", variant: { ...offer, id: "" } },
  { kind: "single", variant: offerWithoutGrossPrice },
  { count: 1, kind: "multiple" },
  { count: 3, kind: "multiple" },
  { kind: "unattributed", onlyVariant: offer },
  { kind: "single", variant: [offer] },
  { kind: "product", variantIds: ["invented"] },
];
it.each(malformed)(
  "fails on malformed compact evidence instead of inventing a link %#",
  async (searchMatch) => {
    products = [card("p1", 2, searchMatch)];
    await expect(results("933a2m8")).rejects.toMatchObject({
      code: "catalog_search_match_malformed",
    });
  },
);

it("does not invent a match when the owner sent no evidence", async () => {
  products = [card("p1", 2)];
  const listing = await results("M8");
  await expect(readSearchVariantMatches(listing.products, "M8")).rejects.toMatchObject({
    code: "catalog_search_match_malformed",
  });
});
