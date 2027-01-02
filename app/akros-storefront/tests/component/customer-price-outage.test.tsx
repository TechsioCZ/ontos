import { createOperation } from "@ontos/storefront-runtime";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import { prerender } from "react-dom/static.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { Schema, Struct } from "effect";

import HomePage from "@/app/(home)/page";
import { GET as checkoutRecommendations } from "@/app/api/ontos/checkout/recommendations/route";
import CategoryPage from "@/app/kategorie/[slug]/page";
import NewsPage from "@/app/novinky-a-akce/page";
import { POST as searchHeader } from "@/app/api/ontos/search/route";
import SearchPage from "@/app/vyhledavani/page";
import { CartProvider } from "@/features/cart/cart-provider";
import { resolveCartImport } from "@/ontos/cart-import";
import { readCartProducts } from "@/ontos/catalog-server";
import { resolveReorder } from "@/ontos/reorder";
import { clearSharedReads } from "@/ontos/shared-read";
import { fillSuggestionIndex } from "@/ontos/suggestion-index";
import { storefrontRuntime } from "@/ontos/runtime";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { portalAccountAnswer } from "../support/portal-account";
import { StorefrontProviders } from "../support/storefront";
import { suggestionRow } from "../support/suggestion-fixture";

// Every place that shows or uses a catalogue price, while the customer's own prices cannot be read.
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const customer = "commerce-portal.session_token=fixture-only";
const PUBLIC = /1,21\sKč/u;
const UNAVAILABLE = "Cena není dostupná";

const card = (id: string, index: number, labels = {}) => ({
  active: true,
  availability: "IN_STOCK",
  catalogProductId: `${index}1111111-1111-4111-8111-111111111111`,
  catalogVariantId: `${index}2222222-2222-4222-8222-222222222222`,
  categoryId: "srouby",
  currentPriceMinor: 100,
  gallery: ["/akros/products/product-02.jpg"],
  grossPriceMinor: 121,
  id,
  imageSrc: "/akros/products/product-02.jpg",
  minimumQuantity: 1,
  name: `Šroub ${id}`,
  sku: `SKU-${id}`,
  slug: id,
  stockOnHand: 20,
  stockTracked: true,
  unit: "ks",
  variantSummary: { count: 0, minGrossPriceMinor: null, stockOnHand: 0, units: [] },
  vatRate: 21,
  ...labels,
});
const listed = card("listed", 1);
const featured = card("featured", 2, { featuredPosition: 1 });
const fresh = card("fresh", 3, { isNew: true });
const sale = card("sale", 4, { isSale: true });
const category = {
  hasChildren: false,
  id: "srouby",
  name: "Šrouby",
  parentId: null,
  position: 1,
  slug: "srouby",
};
const decodeQuery = Schema.decodeUnknownSync(
  Schema.Struct({ view: Schema.Struct({ storefrontCatalog: Schema.JsonObject }) }),
);
/** One group whose variant B alone the word "M8" names; the customer's prices of its variants differ. */
const SIZES = { A: "M6", B: "M8", C: "M10" } as const;
const unitOf = (name: string) =>
  name === "featured" ? featured.catalogVariantId : `${name}3333333-3333-4333-8333-333333333333`;
const offer = (name: "A" | "B" | "C") => ({
  availability: "IN_STOCK",
  currency: "CZK",
  grossPriceMinor: 12_100,
  id: name,
  name: SIZES[name],
  priceMinor: 10_000,
  sku: `G-${name}`,
  stockOnHand: 20,
  unit: "ks",
});
const group = (query: Schema.JsonObject) => {
  const asked = Schema.decodeUnknownSync(Schema.Array(Schema.String))(
    query.variantIds ?? ["A", "B", "C"],
  );
  return {
    ...Struct.omit(card("group", 5), ["catalogVariantId"]),
    currentPriceMinor: 10_000,
    grossPriceMinor: 12_100,
    variantSummary: { count: 3, minGrossPriceMinor: 12_100, stockOnHand: 60, units: ["ks"] },
    ...(query.fields === "full" && {
      variantRecords: (["A", "B", "C"] as const)
        .filter((name) => asked.includes(name))
        .map((name) => ({ ...offer(name), active: true, catalogVariantId: unitOf(name) })),
    }),
    ...(query.q !== undefined && { searchMatch: { kind: "single", variant: offer("B") } }),
  };
};
const isGroupRead = (query: Schema.JsonObject) =>
  query.q !== undefined || JSON.stringify(query.productIds ?? []).includes("group");
const selected = (query: Schema.JsonObject) => {
  if (isGroupRead(query)) {
    return [group(query)];
  }
  if (query.mode === "categories") {
    return [];
  }
  if (query.featured === true) {
    return [featured];
  }
  if (query.label !== undefined) {
    return query.label === "new" ? [fresh] : [sale];
  }
  return [listed];
};

const decodeQuestion = Schema.decodeUnknownSync(
  Schema.Struct({ variants: Schema.Array(Schema.Struct({ variantId: Schema.String })) }),
);

let network: Awaited<ReturnType<typeof serveHttp>>;
let brand: string;
let refusal: number;
/** This many price questions are refused for a moment; the next ones are answered. */
let passing: number;
let passingCode: string;
let priceReads: number;
/** The customer's net price of each variant of the group, in Kč; null for one nobody can decide. */
let groupPrices: Record<string, string | null> | null;
/** The variants of each price question. */
let asked: string[][];
const browsers: Window[] = [];

beforeEach(async () => {
  refusal = 503;
  passing = 0;
  passingCode = "CUSTOMER_DATA_UNAVAILABLE";
  priceReads = 0;
  groupPrices = null;
  asked = [];
  brand = "akros";
  const owners = ownerDouble((owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(activeMarketCatalog);
    }
    const products = selected(decodeQuery(owner.query).view.storefrontCatalog);
    return Response.json({
      categories: [category],
      homepageFeaturedProductIds: ["featured"],
      market: catalogMarket,
      page: 1,
      pageSize: 24,
      products,
      revision: 1,
      suggestions: [
        suggestionRow({ id: "listed", name: listed.name, sku: listed.sku }),
        suggestionRow({
          catalogProductId: group({}).catalogProductId,
          id: "group",
          name: group({}).name,
          sku: group({}).sku,
          variants: (["A", "B", "C"] as const).map((name) => ({
            id: name,
            name: SIZES[name],
            priceMinor: 10_000,
            sku: `G-${name}`,
          })),
        }),
      ],
      total: products.length,
    });
  });
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname.endsWith("/portal-account")) {
      return portalAccountAnswer();
    }
    if (!new URL(request.url).pathname.endsWith("/portal-account/catalog-page-prices")) {
      return await owners(request);
    }
    priceReads += 1;
    if (passing > 0) {
      passing -= 1;
      return Response.json({ code: passingCode }, { status: 503 });
    }
    if (groupPrices === null) {
      return Response.json({ code: "OUTAGE" }, { status: refusal });
    }
    const { variants } = decodeQuestion(await request.json());
    const names = Object.keys(groupPrices).filter((name) =>
      variants.some(({ variantId }) => variantId === unitOf(name)),
    );
    // The featured cards beside a category ask for their own prices.
    if (names.length > 0) {
      asked.push(names);
    }
    return Response.json({
      outcome: "PRICED",
      prices: names.map((name) => {
        const netAmount = groupPrices?.[name] ?? null;
        return netAmount === null
          ? { outcome: "PRICING_CONFLICT", variantId: unitOf(name) }
          : {
              currencyCode: "CZK",
              netAmount,
              outcome: "PRICE_FOUND",
              priceGroupId: "33333333-3333-4333-8333-333333333333",
              variantId: unitOf(name),
            };
      }),
    });
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  rstest.stubEnv(
    "ONTOS_STOREFRONT_ERP_OFFERS",
    JSON.stringify({
      [legalEntityId]: {
        channelId: "B2C",
        currencyCode: "CZK",
        marketId: catalogMarket.marketId,
        unitId: "44444444-4444-4444-8444-444444444444",
        unitQuantity: "1",
      },
    }),
  );
  stubStorefrontClient();
});
afterEach(async () => {
  try {
    await network.idle();
  } finally {
    await network.close();
    rstest.unstubAllEnvs();
    await Promise.all(browsers.splice(0).map((browser) => browser.happyDOM.close()));
  }
});

const visiting = async <A,>(cookie: string, work: () => Promise<A>) => {
  rstest.stubEnv("STOREFRONT_BRAND", brand);
  const context = nextRequest(`${network.origin}/cs`, {
    headers: {
      ...(cookie !== "" && { cookie }),
      host: new URL(network.origin).host,
      "x-akros-market-locale": "cs",
    },
  });
  try {
    return await context.run(work);
  } finally {
    await context.close();
  }
};
/** The text of each product card of the resolved page, by its product's name. */
const cardsOf = async (page: () => Promise<ReactNode>, cookie: string) =>
  await visiting(cookie, async () => {
    const { default: singletonRouter } = await import("next/router");
    const router = adaptForAppRouterInstance(singletonRouter);
    const content = await page();
    const errors: unknown[] = [];
    const { prelude } = await prerender(
      <AppRouterContext.Provider value={router}>
        <StorefrontProviders>
          <CartProvider storage={null}>{content}</CartProvider>
        </StorefrontProviders>
      </AppRouterContext.Provider>,
      {
        onError: (error) => {
          errors.push(error);
        },
        progressiveChunkSize: Number.MAX_SAFE_INTEGER,
      },
    );
    const html = await new Response(prelude).text();
    if (errors.length > 0) {
      throw new AggregateError(errors, "Page render failed");
    }
    const browser = new Window();
    browsers.push(browser);
    const document = new browser.DOMParser().parseFromString(html, "text/html");
    return [...document.querySelectorAll("main article article, main article:not(:has(article))")]
      .map((element) => element.textContent)
      .filter((text) => text.includes("Šroub "));
  });

const pages = {
  category: {
    names: ["Šroub listed", "Šroub featured"],
    page: async () =>
      await CategoryPage({
        params: Promise.resolve({ slug: "srouby" }),
        searchParams: Promise.resolve({}),
      }),
  },
  home: { names: ["Šroub featured"], page: async () => await HomePage() },
  news: { names: ["Šroub fresh", "Šroub sale"], page: async () => await NewsPage() },
};

describe.each(["akros", "sroubshop"])("%s, own prices unreadable", (storefront) => {
  beforeEach(() => {
    brand = storefront;
  });

  it.each(["home", "category", "news"] as const)(
    "%s shows a signed-in customer no amount, and a guest the public one",
    async (name) => {
      const { names, page } = pages[name];
      const own = await cardsOf(page, customer);
      expect(own).toHaveLength(names.length);
      for (const [index, text] of own.entries()) {
        expect(text).toContain(names[index]);
        expect(text).toContain(UNAVAILABLE);
        expect(text).not.toContain("Kč");
      }
      const guest = await cardsOf(page, "");
      expect(guest).toHaveLength(names.length);
      for (const text of guest) {
        expect(text).toMatch(PUBLIC);
      }
    },
  );
});

describe("the signed-in home after a price refusal that passes", () => {
  beforeEach(() => {
    groupPrices = { featured: "0.80" };
  });

  it.each(["CUSTOMER_DATA_UNAVAILABLE", "AUTHORIZATION_UNAVAILABLE"])(
    "shows the customer's price on the first load (%s)",
    async (code) => {
      passing = 1;
      passingCode = code;
      const [text] = await cardsOf(pages.home.page, customer);
      expect(text).toMatch(/0,97\sKč/u);
      expect(text).not.toMatch(PUBLIC);
      expect(priceReads).toBe(2);
    },
  );

  it("asks once more and no further, and then shows no amount rather than the public one", async () => {
    passing = 9;
    const [text] = await cardsOf(pages.home.page, customer);
    expect(text).toContain(UNAVAILABLE);
    expect(text).not.toContain("Kč");
    expect(priceReads).toBe(2);
  });

  it("is a guest's when the session has ended meanwhile", async () => {
    passing = 1;
    groupPrices = null;
    refusal = 401;
    const [text] = await cardsOf(pages.home.page, customer);
    expect(text).toMatch(PUBLIC);
    expect(priceReads).toBe(2);
    await cardsOf(pages.home.page, "");
    expect(priceReads).toBe(2);
  });
});

it("prices a page for a refused session as for a guest", async () => {
  refusal = 401;
  const [text] = await cardsOf(pages.home.page, customer);
  expect(text).toMatch(PUBLIC);
});

describe.each([
  { category: /od\s*12,10\sKč/u, sibling: "10" },
  { category: /Cena není dostupná/u, sibling: null },
])("a hit of one variant at 20 Kč whose sibling is at $sibling", ({ category: shown, sibling }) => {
  beforeEach(async () => {
    groupPrices = { A: sibling, B: "20", C: "30" };
    clearSharedReads();
    await fillSuggestionIndex("cs");
  });

  it("is its whole group in a filtered category", async () => {
    const [text] = await cardsOf(
      async () =>
        await CategoryPage({
          params: Promise.resolve({ slug: "srouby" }),
          searchParams: Promise.resolve({ q: "M8" }),
        }),
      customer,
    );
    expect(asked).toEqual([["A", "B", "C"]]);
    expect(text).toMatch(shown);
    expect(text).not.toMatch(/24,20\sKč/u);
  });

  it("is that variant alone on the results page and in the header", async () => {
    const [text] = await cardsOf(
      async () => await SearchPage({ searchParams: Promise.resolve({ q: "M8" }) }),
      customer,
    );
    expect(text).toMatch(/24,20\sKč/u);
    expect(text).not.toMatch(/od\s*24,20/u);
    const header = await visiting(customer, async () => {
      const response = await searchHeader(
        new Request(`${network.origin}/api/ontos/search`, {
          body: JSON.stringify({ prices: true, q: "M8" }),
          headers: {
            "content-type": "application/json",
            cookie: customer,
            host: new URL(network.origin).host,
          },
          method: "POST",
        }),
      );
      return await response.json();
    });
    expect(header).toMatchObject({
      items: [{ priceIsFrom: false, priceMinor: 2420, productId: "group" }],
    });
    expect(asked).toEqual([["B"], ["B"]]);
  });
});

it("recommends products in the cart without an amount", async () => {
  const cards = Schema.decodeUnknownSync(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        priceMinor: Schema.Finite,
        priceUnavailableReason: Schema.optionalKey(Schema.String),
      }),
    ),
  );
  const read = async (cookie: string) =>
    await visiting(cookie, async () => {
      const response = await checkoutRecommendations(new Request(`${network.origin}/cs`));
      return cards(await response.json());
    });
  expect(await read(customer)).toEqual([
    { id: "featured", priceMinor: 0, priceUnavailableReason: "missing-price" },
  ]);
  expect(await read("")).toEqual([{ id: "featured", priceMinor: 121 }]);
});

it("puts no reordered or imported item into the cart at the public price", async () => {
  const operation = storefrontRuntime.runSync(createOperation());
  const line = { productId: "listed", quantity: 1, sku: "SKU-listed" };
  try {
    const read = async (cookie: string) =>
      await visiting(cookie, async () => ({
        imported: await resolveCartImport([{ code: line.sku, quantity: 1, row: 1 }], {
          operation,
        }),
        reordered: resolveReorder(
          { lines: [{ ...line, productName: "Šroub", unitPriceMinor: 99, vatRate: 21 }] },
          await readCartProducts([line], { operation }),
        ),
      }));
    const own = await read(customer);
    expect(own.reordered).toEqual({
      items: [],
      skipped: [{ reason: "price-unavailable", sku: "SKU-listed" }],
    });
    expect(own.imported.items).toEqual([]);
    expect(own.imported.rows).toMatchObject([{ status: "price-unavailable" }]);
    const guest = await read("");
    expect(guest.reordered.items).toMatchObject([{ priceMinor: 121 }]);
    expect(guest.imported.items).toMatchObject([{ priceMinor: 121 }]);
  } finally {
    operation.dispose();
  }
});
