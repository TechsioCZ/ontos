import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { Window } from "happy-dom";
import { clearSharedReads } from "@/ontos/shared-read";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { landing } from "../support/landing";
import { ownerDouble, PORTAL_ACCOUNT_PATH, stubStorefrontClient } from "../support/owner-relay";
import type { OwnerCall } from "../support/owner-relay";

const legalEntityId = "71000000-0000-4000-8000-000000000024";
const customer = "commerce-portal.session_token=fixture-only";
const catalogProductId = "11111111-1111-4111-8111-111111111111";
const catalogVariantId = (variantId: string) =>
  `${variantId === "m6x20" ? "2" : "3"}2222222-2222-4222-8222-222222222222`;

const card = (size: number, grossMinor: number | null = 1210) => ({
  catalogVariantId: catalogVariantId(`m6x${size}`),
  detailPath: `/produkt/sroub-m6?variantDetail=m6x${size}`,
  imageSrc: `/akros/products/product-${size}.jpg`,
  parameters: [{ label: "Délka", unit: "mm", value: String(size) }],
  ...(grossMinor !== null && {
    price: { currency: "CZK", grossMinor, netMinor: Math.round(grossMinor / 1.21), unit: "ks" },
  }),
  productName: "Šroub se šestihrannou hlavou",
  variant: { productId: "sroub", variantId: `m6x${size}` },
  variantCode: `S-${size}`,
  variantName: `M6 × ${size}`,
});
const section = (index: number, name: string, cards: readonly ReturnType<typeof card>[]) => ({
  cards,
  id: `60000000-0000-4000-8000-00000000000${index}`,
  name,
});
const resolved = (sections: readonly ReturnType<typeof section>[], configured = true) =>
  Response.json({ configured, resolvedAt: "2027-01-01T08:00:00.000Z", sections });

const publicProduct = {
  active: true,
  availability: "IN_STOCK",
  catalogProductId,
  categoryId: "srouby",
  currentPriceMinor: 1000,
  grossPriceMinor: 1210,
  id: "sroub",
  imageSrc: "/akros/products/product-02.jpg",
  name: "Doporučený šroub",
  sku: "S",
  slug: "sroub-m6",
  stockOnHand: 20,
  unit: "ks",
  variantSummary: { count: 2, minGrossPriceMinor: 1210, stockOnHand: 20, units: ["ks"] },
  vatRate: 21,
};
const variantRecords = ["m6x20", "m6x40"].map((id) => ({
  active: true,
  availability: "IN_STOCK",
  catalogVariantId: catalogVariantId(id),
  currency: "CZK",
  discountsExcluded: false,
  grossPriceMinor: 1210,
  id,
  name: id,
  priceMinor: 1000,
  sku: id,
  stockOnHand: 20,
  unit: "ks",
}));

let network: Awaited<ReturnType<typeof serveHttp>>;
let browser: Window;
/** What Merchandise answers to the read of the resolved sections. */
let answer: (owner: OwnerCall) => Response | Promise<Response>;
/** Settles once the featured products were asked for. */
let featuredAsked: PromiseWithResolvers<void>;
/** Settles when the test is over. */
let testOver: PromiseWithResolvers<void>;
let asked: OwnerCall["query"][];
let sessionAdmitted: boolean;
/** The customer's net price of every variant in Kč; null while Pricing is out. */
let ownPrice: string | null;
/** The dealer discount of the customer's company, in hundredths of a percent. */
let dealerDiscountBps: number;

beforeEach(async () => {
  clearSharedReads();
  asked = [];
  featuredAsked = Promise.withResolvers();
  testOver = Promise.withResolvers();
  sessionAdmitted = true;
  ownPrice = null;
  dealerDiscountBps = 0;
  browser = new Window();
  const owners = ownerDouble((owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(activeMarketCatalog);
    }
    if (owner.path === PORTAL_ACCOUNT_PATH) {
      return sessionAdmitted
        ? Response.json({ account: { id: "account-1", partyId: "party-1" } })
        : Response.json({}, { status: 401 });
    }
    if (owner.readName === "resolved-homepage-sections") {
      asked.push(owner.query);
      return answer(owner);
    }
    const query = JSON.stringify(owner.query);
    if (query.includes('"featured":true')) {
      featuredAsked.resolve();
    }
    const full = query.includes('"fields":"full"');
    return Response.json({
      categories: [],
      homepageFeaturedProductIds: ["sroub"],
      market: catalogMarket,
      products: [full ? { ...publicProduct, variantRecords } : publicProduct],
      revision: 1,
      total: 1,
    });
  });
  network = await serveHttp(async (request) => {
    if (!new URL(request.url).pathname.endsWith("/portal-account/catalog-page-prices")) {
      return await owners(request);
    }
    return ownPrice === null
      ? Response.json({ code: "OUTAGE" }, { status: 503 })
      : Response.json({
          ...(dealerDiscountBps > 0 && { dealerDiscountBps }),
          outcome: "PRICED",
          prices: variantRecords.map((variant) => ({
            currencyCode: "CZK",
            netAmount: ownPrice,
            outcome: "PRICE_FOUND",
            priceGroupId: "33333333-3333-4333-8333-333333333333",
            variantId: variant.catalogVariantId,
          })),
        });
  });
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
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
  testOver.resolve();
  await browser.happyDOM.close();
  await network.idle();
  await network.close();
  rstest.unstubAllEnvs();
});

const home = async (cookie?: string) => {
  const html = await landing(network.origin, cookie === undefined ? {} : { cookie });
  const main = new browser.DOMParser().parseFromString(html, "text/html").querySelector("main");
  if (main === null) {
    throw new Error("The homepage has no main content");
  }
  return main;
};
const titles = (main: Awaited<ReturnType<typeof home>>) =>
  [...main.querySelectorAll("section h2")].map(({ textContent }) => textContent);
const cardsOf = (main: Awaited<ReturnType<typeof home>>) => [
  ...main.querySelectorAll("section > div article.min-w-0"),
];

it("S03 shows two variants of one product as two cards that link to exactly themselves and sell nothing", async () => {
  answer = () => resolved([section(1, "Nejprodávanější", [card(20), card(40, 2420)])]);
  const main = await home();
  expect(titles(main)).toEqual(["Nejprodávanější"]);
  const cards = cardsOf(main);
  expect(cards).toHaveLength(2);
  for (const [index, size] of [20, 40].entries()) {
    const shown = cards[index];
    expect(shown.querySelector(".sf-product-card__name-link")?.textContent).toBe(`M6 × ${size}`);
    expect(shown.textContent).toContain(`Délka: ${size} mm`);
    expect(shown.textContent).toMatch(size === 20 ? /12,10\sKč/u : /24,20\sKč/u);
    expect(shown.querySelector("img")?.getAttribute("src")).toContain(`product-${size}.jpg`);
    const links = [...shown.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(new Set(links)).toEqual(
      new Set([`/cs/produkt/sroub-m6?variantIds=m6x${size}#product-variants`]),
    );
    expect(shown.querySelector("input")).toBeNull();
    expect(shown.textContent).not.toMatch(/do košíku/iu);
  }
});

it("S08 leaves no trace of a section without cards and keeps the others", async () => {
  // The owner lists only sections with cards.
  answer = () => resolved([section(2, "Tipy", [card(20)])]);
  const main = await home();
  expect(titles(main)).toEqual(["Tipy"]);
  expect(cardsOf(main)).toHaveLength(1);
  expect(main.querySelectorAll("[data-sf-product-listing]")).toHaveLength(1);
});

it("resolves the sections for every request and customer anew", async () => {
  answer = () => resolved([section(1, "Nejprodávanější", [card(20), card(40)])]);
  ownPrice = "5";
  expect(cardsOf(await home())).toHaveLength(2);
  // Sold out meanwhile: the next load shows it, without waiting for any cache.
  answer = () => resolved([section(1, "Nejprodávanější", [card(40)])]);
  expect(cardsOf(await home()).map((shown) => shown.textContent)).toEqual([
    expect.stringMatching(/M6 × 40.*12,10\sKč/u),
  ]);
  expect(cardsOf(await home(customer)).map((shown) => shown.textContent)).toEqual([
    expect.stringMatching(/M6 × 40.*6,05\sKč/u),
  ]);
  expect(cardsOf(await home()).map((shown) => shown.textContent)).toEqual([
    expect.stringMatching(/M6 × 40.*12,10\sKč/u),
  ]);
  const guest = {
    customer: { kind: "guest" },
    domain: "akros-storefront",
    marketId: catalogMarket.marketId,
  };
  const account = { ...guest, customer: { customerAccountId: "account-1", kind: "account" } };
  expect(asked).toEqual([guest, guest, account, guest]);
});

it("shows a company's buyer the same cards at the price class less the discount, and the next guest the public price", async () => {
  ownPrice = "1.05";
  dealerDiscountBps = 4500;
  answer = () => resolved([section(1, "Nejprodávanější", [card(20), card(40)])]);
  const names = (cards: ReturnType<typeof cardsOf>) =>
    cards.map((shown) => shown.querySelector(".sf-product-card__name-link")?.textContent);
  const company = cardsOf(await home(customer));
  for (const shown of company) {
    expect(shown.textContent).toMatch(/0,58\sKč/u);
    expect(shown.textContent).not.toMatch(/12,10\sKč/u);
  }
  const guest = cardsOf(await home());
  expect(names(guest)).toEqual(names(company));
  for (const shown of guest) {
    expect(shown.textContent).toMatch(/12,10\sKč/u);
    expect(shown.textContent).not.toMatch(/0,58/u);
  }
});

it("shows a customer no amount while their own price cannot be read", async () => {
  answer = () => resolved([section(1, "Nejprodávanější", [card(20)])]);
  const [shown] = cardsOf(await home(customer));
  expect(shown.textContent).toContain("M6 × 20");
  expect(shown.textContent).toContain("Cena není dostupná");
  expect(shown.textContent).not.toContain("Kč");
});

it("shows a customer the card without any amount while the owner states no price for them", async () => {
  ownPrice = "5";
  answer = () => resolved([section(1, "Nejprodávanější", [card(20, null)])]);
  const cards = cardsOf(await home(customer));
  expect(cards).toHaveLength(1);
  expect(cards[0].textContent).toContain("M6 × 20");
  expect(cards[0].textContent).toContain("Cena není dostupná");
  expect(cards[0].textContent).not.toContain("Kč");
});

it("shows neither sections nor the featured products when no active section has a card", async () => {
  answer = () => resolved([]);
  const main = await home();
  expect(titles(main)).toEqual([]);
  expect(main.querySelectorAll("[data-sf-product-listing]")).toHaveLength(0);
  expect(main.textContent).not.toContain("Doporučený šroub");
  expect(main.querySelector("[data-catalog-answered]")).not.toBeNull();
});

it("asks for the featured products without waiting for the sections", async () => {
  answer = async () => {
    await featuredAsked.promise;
    return resolved([section(1, "Nejprodávanější", [card(20)])]);
  };
  expect(titles(await home())).toEqual(["Nejprodávanější"]);
});

it("shows a refused session the guest's sections", async () => {
  sessionAdmitted = false;
  answer = () => resolved([section(1, "Nejprodávanější", [card(20)])]);
  const [shown] = cardsOf(await home(customer));
  expect(shown.textContent).toMatch(/12,10\sKč/u);
  expect(asked).toMatchObject([{ customer: { kind: "guest" } }]);
});

it.each([
  { name: "no section is active", reply: () => resolved([], false) },
  {
    name: "the read does not answer",
    reply: async () => {
      await testOver.promise;
      return resolved([section(1, "Nejprodávanější", [card(20)])]);
    },
  },
  { name: "the read is refused", reply: () => Response.json({}, { status: 404 }) },
  { name: "the answer is malformed", reply: () => Response.json({ sections: [{}] }) },
])("keeps the featured products when $name", async ({ reply }) => {
  answer = reply;
  const main = await home();
  expect(titles(main)).toEqual(["Doporučujeme"]);
  expect(cardsOf(main)).toHaveLength(1);
  expect(main.textContent).toContain("Doporučený šroub");
  expect(main.querySelector("[data-catalog-answered]")).not.toBeNull();
});
