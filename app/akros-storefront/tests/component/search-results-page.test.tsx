import { Window } from "happy-dom";
import assert from "node:assert/strict";
import { prerender } from "react-dom/static.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { getURLFromRedirectError } from "next/dist/client/components/redirect";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { Schema } from "effect";

import SearchPage from "@/app/vyhledavani/page";
import { CartProvider } from "@/features/cart/cart-provider";
import type { ClientMarket } from "@/ontos/market-context";
import { fillSuggestionIndexes } from "@/ontos/suggestion-index";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { testMarket } from "../support/market-fixture";
import { StorefrontProviders } from "../support/storefront";
import { suggestionRow } from "../support/suggestion-fixture";
import type { FixtureProduct } from "../support/suggestion-fixture";

const legalEntityId = "71000000-0000-4000-8000-000000000024";
const catalogProductId = "11111111-1111-4111-8111-111111111111";
const catalogVariantId = "22222222-2222-4222-8222-222222222222";
const PRICES = "/portal-account/catalog-page-prices";
const ownerQuery = Schema.decodeUnknownSync(
  Schema.Struct({ view: Schema.Struct({ storefrontCatalog: Schema.JsonObject }) }),
);
const decodeIds = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const vruty: FixtureProduct = {
  id: "vruty",
  name: "Vruty DIN 7997",
  sku: "7997",
  // As merchandise adds a synonym: one more word of the product's own texts.
  text: "wkret",
  variants: [
    { id: "v1", name: "vrut M8 × 30", sku: "7997-830", text: "pozinkovaný" },
    { id: "v2", name: "vrut M8 × 50", sku: "7997-850", text: "nerez" },
    { id: "v3", name: "vrut M8 × 60", sku: "7997-860", text: "nerez" },
  ],
};
const sroubky: readonly FixtureProduct[] = Array.from({ length: 30 }, (_, index) => {
  const number = String(index + 1).padStart(2, "0");
  return { id: `sroub-${number}`, name: `Šroub ${number}`, sku: `S${number}`, text: "ocel" };
});

let network: Awaited<ReturnType<typeof serveHttp>>;
let products: readonly FixtureProduct[];
let ownerCalls: Schema.JsonObject[];
let cardGate: Promise<null> | null;
let outage: boolean;
let prices: () => Response | Promise<Response>;
const browsers: Window[] = [];

const cardReads = () => ownerCalls.filter(({ productIds }) => productIds !== undefined);
const otherReads = () => ownerCalls.filter(({ productIds }) => productIds === undefined);

/** The owner's own card (or, with `variantIds`, detail) of the asked products. */
const cardsOf = (query: Schema.JsonObject) => {
  const asked = decodeIds(query.productIds);
  const variants = decodeIds(query.variantIds ?? []);
  return products
    .filter(({ id }) => asked.includes(id))
    .map((product) => {
      const row = suggestionRow(product);
      return {
        ...row.product,
        imageAlt: `Fotka ${product.name}`,
        isAction: true,
        shortDescription: `Popis ${product.name}`,
        ...(query.fields === "full" && {
          description: "Dlouhý text jen pro detail",
          variantRecords: row.variants
            .filter(([id]) => variants.includes(id))
            .map(([id, name, sku, , availability, stockOnHand, grossPriceMinor, priceMinor]) => ({
              active: true,
              availability,
              grossPriceMinor,
              id,
              name,
              originalPriceMinor: 200,
              priceMinor,
              sku,
              stockOnHand,
            })),
        }),
      };
    });
};

beforeEach(async () => {
  products = [...sroubky, vruty];
  ownerCalls = [];
  cardGate = null;
  outage = false;
  prices = () => new Response(null, { status: 503 });
  const owners = ownerDouble(async (owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(activeMarketCatalog);
    }
    const query = ownerQuery(owner.query).view.storefrontCatalog;
    ownerCalls.push(query);
    if (outage) {
      return Response.json({ code: "unavailable" }, { status: 500 });
    }
    if (query.productIds !== undefined) {
      await cardGate;
      return Response.json({ market: catalogMarket, products: cardsOf(query), revision: 1 });
    }
    return Response.json({
      categories: [],
      market: catalogMarket,
      products: [],
      revision: 1,
      ...(query.mode === "suggestions" && {
        suggestions: products.map(suggestionRow),
        total: products.length,
      }),
    });
  });
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith(PRICES)) {
      return await prices();
    }
    return pathname.endsWith("/contents")
      ? Response.json({ changePosition: 1, complete: true, entries: [] })
      : await owners(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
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

/** The whole resolved document: its cards by link, and its text. */
const visit = async (
  query: { page?: string; q?: string },
  cookie = "",
  market: ClientMarket = testMarket,
) => {
  const context = nextRequest(`${network.origin}/cs/vyhledavani`, {
    headers: {
      "x-akros-market-locale": "cs",
      ...(cookie !== "" && { cookie }),
      host: new URL(network.origin).host,
    },
  });
  try {
    return await context.run(async () => {
      const { default: singletonRouter } = await import("next/router");
      const content = await SearchPage({ searchParams: Promise.resolve(query) });
      const router = adaptForAppRouterInstance(singletonRouter);
      const errors: unknown[] = [];
      const { prelude } = await prerender(
        <AppRouterContext.Provider value={router}>
          <StorefrontProviders market={market}>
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
        throw new AggregateError(errors, "Results render failed");
      }
      const browser = new Window();
      browsers.push(browser);
      const document = new browser.DOMParser().parseFromString(html, "text/html");
      const cards = [...document.querySelectorAll("main article")];
      return {
        cards: cards.map((card) => card.textContent),
        hrefs: cards.map((card) => card.querySelector("a")?.getAttribute("href")),
        images: cards.map((card) => card.querySelector("img")?.getAttribute("alt")),
        text: document.querySelector("main")?.textContent ?? "",
      };
    });
  } finally {
    await context.close();
  }
};
/** The page may give a slow loopback's card texts to the next visit: visit until they are there. */
const visitWithTexts = async (query: { page?: string; q?: string }, cookie?: string) => {
  let shown = await visit(query, cookie);
  await rstest.waitFor(async () => {
    shown = await visit(query, cookie);
    expect(shown.cards[0]).toContain("Popis ");
  });
  return shown;
};

describe("the results of a word", () => {
  beforeEach(async () => {
    await fillSuggestionIndexes();
    await network.idle();
    ownerCalls = [];
  });

  // Before: every new word cost a search read of its own, and a page past the end two.
  it("asks the owner nothing for the word, and reads each shown card's texts once", async () => {
    const first = await visitWithTexts({ q: "šroub" });
    expect(first.hrefs).toEqual(sroubky.slice(0, 24).map(({ id }) => `/cs/produkt/${id}`));
    expect(first.cards[0]).toContain("Popis Šroub 01");
    expect(first.cards[0]).toContain("Akce");
    expect(first.images[0]).toBe("Fotka Šroub 01");
    expect(cardReads()).toHaveLength(1);
    expect(cardReads()[0]).toMatchObject({
      fields: "card",
      pageSize: 24,
      productIds: sroubky.slice(0, 24).map(({ id }) => id),
    });
    // Another word with the same products: nothing at all.
    const second = await visit({ q: "sroub ocel" });
    expect(second.cards[0]).toContain("Popis Šroub 01");
    expect(cardReads()).toHaveLength(1);
    // Page nine of two: the last page, with only its own six cards read.
    const last = await visitWithTexts({ page: "9", q: "šroub" });
    expect(last.hrefs).toEqual(sroubky.slice(24).map(({ id }) => `/cs/produkt/${id}`));
    expect(cardReads()).toHaveLength(2);
    expect(cardReads()[1]).toMatchObject({ pageSize: 6 });
    // No hit and no word: nothing.
    const none = await visit({ q: "neexistuje" });
    expect(none.text).toContain("neexistuje");
    expect(none.cards).toEqual([]);
    await visit({ q: "  " });
    expect(cardReads()).toHaveLength(2);
    expect(otherReads()).toEqual([]);
  });

  it("does not wait for a slow owner's card texts, and shows them on the next visit", async () => {
    const slow = Promise.withResolvers<null>();
    cardGate = slow.promise;
    const first = await visit({ q: "šroub 07" }).finally(() => slow.resolve(null));
    expect(first.hrefs).toEqual(["/cs/produkt/sroub-07"]);
    expect(first.cards[0]).toContain("S07");
    expect(first.cards[0]).not.toContain("Popis");
    await network.idle();
    const next = await visitWithTexts({ q: "šroub 07" });
    expect(next.cards[0]).toContain("Popis Šroub 07");
    expect(cardReads()).toHaveLength(1);
  });

  it("opens the variants the word names, with the one variant's original price", async () => {
    const one = await visitWithTexts({ q: "vrut pozinkovany" });
    expect(one.hrefs).toEqual(["/cs/produkt/vruty?variantIds=v1#product-variants"]);
    expect(one.cards[0]).toMatch(/2,00\sKč/u);
    expect(one.cards[0]).not.toContain("Dlouhý text");
    expect(cardReads()[0]).toMatchObject({ fields: "full", variantIds: ["v1"] });
    const several = await visitWithTexts({ q: "vrut nerez" });
    expect(several.hrefs).toEqual(["/cs/produkt/vruty?variant=vrut+nerez#product-variants"]);
    // A misspelled word finds the same, and its link filters by the corrected word.
    const misspelled = await visitWithTexts({ q: "vruut nerez" });
    expect(misspelled.hrefs).toEqual(several.hrefs);
  });

  it("says which word the results are for when a typo was corrected, and only then", async () => {
    const notice = "Zobrazujeme výsledky pro";
    const corrected = await visit({ q: "srouub" });
    expect(corrected.cards).toHaveLength(24);
    expect(corrected.text).toContain("Dotaz: „srouub“");
    expect(corrected.text).toContain(`${notice} šroub`);
    // The rest of the query stays as it was typed.
    const partly = await visit({ q: "Vruut DIN 7997" });
    expect(partly.text).toContain(`${notice} vrut DIN 7997`);
    // Without diacritics is no typo, nor is a synonym; a word without any hit is not corrected.
    const typed = ["šroub", "sroub", "wkret", "neexistuje"];
    const shown = await Promise.all(typed.map(async (q) => await visit({ q })));
    expect(shown.map(({ cards }) => cards.length)).toEqual([24, 24, 1, 0]);
    expect(shown.filter(({ text }) => text.includes(notice))).toEqual([]);
  });

  it.each(["šroub 07", "vrut pozinkovany"])(
    "names a company the exact stock with the net price first, and a guest no count (%s)",
    async (q) => {
      const company = await visit({ q }, "", { ...testMarket, brand: "akros", business: true });
      expect(company.cards[0]).toContain("Skladem 20 ks");
      expect(company.cards[0]).toMatch(/1,00\sKč.*1,21\sKč/u);
      const guest = await visit({ q }, "", { ...testMarket, brand: "akros", business: false });
      expect(guest.cards[0]).toContain("Skladem");
      expect(guest.cards[0]).not.toContain("20 ks");
    },
  );

  it("opens an exact SKU directly, without any read", async () => {
    await assert.rejects(
      async () => await visit({ q: " 7997-850 " }),
      (error) =>
        isRedirectError(error) &&
        getURLFromRedirectError(error) === "/cs/produkt/vruty?variantIds=v2#product-variants",
    );
    expect(ownerCalls).toEqual([]);
  });
});

describe("a signed-in customer's results", () => {
  const customer = "commerce-portal.session_token=fixture-only";
  beforeEach(async () => {
    products = [
      { catalogProductId, catalogVariantId, id: "own", name: "Vrut vlastní", sku: "O" },
      { id: "public", name: "Vrut veřejný", priceMinor: 200, sku: "P" },
    ];
    rstest.stubEnv(
      "ONTOS_STOREFRONT_ERP_OFFERS",
      JSON.stringify({
        [legalEntityId]: {
          channelId: "B2C",
          currencyCode: "CZK",
          marketId: "cz",
          unitId: "44444444-4444-4444-8444-444444444444",
          unitQuantity: "1",
        },
      }),
    );
    await fillSuggestionIndexes();
  });

  it("carry the customer's own price, and never leak it to a guest", async () => {
    prices = () =>
      Response.json({
        outcome: "PRICED",
        prices: [
          {
            currencyCode: "CZK",
            netAmount: "0.80",
            outcome: "PRICE_FOUND",
            priceGroupId: "33333333-3333-4333-8333-333333333333",
            variantId: catalogVariantId,
          },
        ],
      });
    const own = await visitWithTexts({ q: "vrut" }, customer);
    expect(own.cards[0]).toMatch(/0,97\sKč/u);
    expect(own.cards[0]).not.toMatch(/1,21\sKč/u);
    expect(own.cards[1]).toMatch(/2,42\sKč/u);
    const guest = await visit({ q: "vrut" });
    expect(guest.cards[0]).toMatch(/1,21\sKč/u);
  });

  it("show no amount, never the public one, when the own price cannot be read", async () => {
    const { cards } = await visit({ q: "vrut" }, customer);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain("Cena není dostupná");
    expect(cards[0]).not.toContain("Kč");
    expect(cards[1]).toMatch(/2,42\sKč/u);
  });
});

it("says that the search is unavailable, never that nothing was found, while no list can answer", async () => {
  outage = true;
  await fillSuggestionIndexes();
  const { cards, text } = await visit({ q: "šroub" });
  expect(cards).toEqual([]);
  expect(text).toContain("Vyhledávání v OntOS je teď nedostupné.");
  expect(text).not.toContain("nenašli");
});
