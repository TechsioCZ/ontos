import { isValidElement } from "react";
import type { ReactNode } from "react";
import { setTimeout as delay } from "node:timers/promises";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { within } from "@testing-library/react";
import { Window } from "happy-dom";
import { Schema, Struct } from "effect";
import { renderToReadableStream } from "react-dom/server.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";

import ProductPage, { generateMetadata } from "@/app/produkt/[slug]/page";
import { RefusedOffer } from "@/components/product-offers";
import type { ProductSections } from "@/components/product-offers";
import { akros } from "@/brand/akros";
import { toClientBrand } from "@/brand";
import { BrandProvider } from "@/brand/brand-context";
import { CartProvider } from "@/features/cart/cart-provider";
import { CatalogProvider } from "@/ontos/catalog-provider";
import { MarketProvider } from "@/ontos/market-context";
import type { CatalogProduct } from "@/ontos/catalog-types";
import { clearSharedReads } from "@/ontos/shared-read";
import { fixtureCatalog, fixtureProducts } from "../support/catalog-fixture";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { nextRequest } from "../support/next-request";
import { activeCompany, portalAccountAnswer } from "../support/portal-account";
import { unmarketedMarket } from "../support/market-fixture";

const withVariants = fixtureProducts.find(
  (candidate) =>
    candidate.detail.variants.length > 2 &&
    candidate.detail.variants.every((variant) => variant.priceMinor > 0),
);
const plainProduct = fixtureProducts.find(
  (candidate) => candidate.detail.variants.length === 0 && candidate.priceMinor > 0,
);
if (withVariants === undefined || plainProduct === undefined) {
  throw new Error("Product detail fixtures require products with and without variants");
}
const plain: CatalogProduct = {
  ...plainProduct,
  // Weight is projected from the source-feed SKU index, not an owner netWeight field.
  sku: "100084a0040035",
  unit: "ks",
};
// product-16800: its cheapest variant packs 1 000 ks, the two variants a shopper opens pack 500 and 100 ks.
const [smallest, large, small] = withVariants.detail.variants;
const packed: CatalogProduct = {
  ...withVariants,
  detail: {
    ...withVariants.detail,
    variants: [
      { ...smallest, packageQuantity: 1000, priceMinor: 50 },
      { ...large, packageQuantity: 500, priceMinor: 138 },
      { ...small, packageQuantity: 100, priceMinor: 373 },
    ].map((variant) => ({
      ...variant,
      minimumQuantity: 1,
      orderQuantityMode: "MINIMUM_MULTIPLE" as const,
      quantityStep: 1,
      stockCount: 5000,
    })),
  },
  id: "product-packed",
  slug: "packed-variants",
};
const personal = {
  ...packed,
  catalogProductId: "personal",
  detail: {
    ...packed.detail,
    variants: packed.detail.variants.map((variant) => ({
      ...variant,
      catalogVariantId: variant.id,
    })),
  },
  id: "personal",
  relatedProductIds: ["related"],
  slug: "personal",
  vatRate: 21,
};
const related = {
  ...plain,
  catalogProductId: "related",
  catalogVariantId: "extra",
  id: "related",
  slug: "related",
  vatRate: 21,
};
const screws = {
  ...packed,
  description: "",
  detail: {
    ...packed.detail,
    descriptionParagraphs: [],
    variants: ["3 x 16", "4 x 30", "6 x 120"].map((label, index) => ({
      ...packed.detail.variants[index],
      label,
      parameters: [],
    })),
  },
  id: "screws",
  name: "VRUTY DIN 7997 </script>",
  slug: "vruty-din-7997",
};
const products = [withVariants, plain, packed, personal, screws];
let prices: PromiseWithResolvers<Response> | null = null;
const asked: string[][] = [];
/** Owner reads of the recommended cards. */
let cardReads = 0;
let completePriceAnswer = false;
let cardUndecided = false;
/** The questions the portal refuses because the session has ended: the product's own, its cards', or both. */
let sessionEnded: "product" | "cards" | "both" | null = null;
/** Holds the product's own price until the cards' question has been answered. */
let productGate: PromiseWithResolvers<null> | null = null;
/** Holds the owner's answer of the recommended card, or of the variant records its price needs. */
let heldCards: { at: "card" | "full"; gate: PromiseWithResolvers<Response | null> } | null = null;
const categories = [
  ...new Map(
    products.flatMap((product) => {
      const category = fixtureCatalog.getCategoryById(product.categoryId);
      return category
        ? fixtureCatalog.getCategoryTrail(category).map((node) => [node.id, node] as const)
        : [];
    }),
  ).values(),
];

// Serve the owner's wire shape: production projection must recover every rendered variant and price.
const ownerProduct = (product: CatalogProduct) => ({
  ...product,
  availability: "IN_STOCK",
  currentPriceMinor: product.detail.priceTiers[0]?.priceExcludingVatMinor ?? product.priceMinor,
  grossPriceMinor: product.priceMinor,
  parameters: product.detail.parameters,
  stockOnHand: product.stockCount,
  stockTracked: true,
  variantRecords: product.detail.variants.map((variant) => ({
    ...variant,
    availability: "IN_STOCK",
    grossPriceMinor: variant.priceMinor,
    name: variant.label,
    priceMinor: variant.priceTiers[0]?.priceExcludingVatMinor ?? variant.priceMinor,
    stockOnHand: variant.stockCount,
  })),
});

/** The recommended card as a group: only a full read carries the variant that is priced. */
const relatedGroup = (full: boolean) => ({
  ...Struct.omit(ownerProduct(related), ["catalogVariantId"]),
  variantRecords: full
    ? [
        {
          catalogVariantId: "extra",
          grossPriceMinor: related.priceMinor,
          id: "extra",
          priceMinor: related.priceMinor,
        },
      ]
    : [],
  variantSummary: { count: 1, minGrossPriceMinor: related.priceMinor },
});

const gatewayRead = Schema.Struct({ audience: Schema.String, query: Schema.Unknown });
const catalogRead = Schema.Struct({
  view: Schema.Struct({
    storefront: Schema.Literal(true),
    storefrontCatalog: Schema.Struct({
      featured: Schema.optional(Schema.Boolean),
      fields: Schema.optional(Schema.String),
      mode: Schema.optional(Schema.String),
      productIds: Schema.optional(Schema.Array(Schema.String)),
      slug: Schema.optional(Schema.String),
    }),
  }),
});

/** The signed-in customer buys for a company. */
let buysForCompany = false;
let network: Awaited<ReturnType<typeof serveHttp>>;
let browser: Window | null = null;
let screen: ReturnType<typeof within>;
// The parser belongs to a separate happy-dom realm, not the Node test globals.
const renderedElement = Schema.declare(
  (value): value is HTMLElement =>
    browser !== null &&
    Schema.is(Schema.ObjectKeyword)(value) &&
    Object.prototype.isPrototypeOf.call(browser.HTMLElement.prototype, value),
);
const cleanup = () => {
  browser?.close();
  browser = null;
};
beforeEach(async () => {
  const ownerRead = ownerDouble(async (owner) => {
    const { audience, query } = Schema.decodeUnknownSync(gatewayRead)({
      audience: owner.owner,
      query: owner.query,
    });
    if (audience === "commerce-market-catalog") {
      return Response.json(activeMarketCatalog);
    }
    if (audience !== "merchandise") {
      return new Response("Unexpected audience", { status: 400 });
    }
    const catalog = Schema.decodeUnknownSync(catalogRead)(query).view.storefrontCatalog;
    if (catalog.productIds?.includes("related") === true) {
      cardReads += 1;
      if (heldCards !== null && heldCards.at === catalog.fields) {
        const refused = await heldCards.gate.promise;
        if (refused !== null) {
          return refused.clone();
        }
      }
    }
    const selected =
      catalog.productIds?.includes("related") === true
        ? [
            heldCards?.at === "full"
              ? relatedGroup(catalog.fields === "full")
              : ownerProduct(related),
          ]
        : products.filter((product) => product.slug === catalog.slug).map(ownerProduct);
    return Response.json({
      categories,
      homepageFeaturedProductIds: [],
      market: catalogMarket,
      page: 1,
      pageSize: 1,
      products: selected,
      total: selected.length,
    });
  });
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname.endsWith("/portal-account")) {
      return portalAccountAnswer(buysForCompany ? activeCompany : null);
    }
    if (prices && new URL(request.url).pathname.endsWith("/portal-account/catalog-page-prices")) {
      const { variants } = Schema.decodeUnknownSync(
        Schema.Struct({ variants: Schema.Array(Schema.Struct({ variantId: Schema.String })) }),
      )(await request.json());
      asked.push(variants.map((v) => v.variantId));
      const question = variants.some((v) => v.variantId === "extra") ? "cards" : "product";
      if (question === "product" && productGate !== null) {
        await productGate.promise;
      }
      if (sessionEnded === "both" || sessionEnded === question) {
        return Response.json({ code: "portal.unauthorized" }, { status: 401 });
      }
      const answered = await prices.promise;
      return answered.clone();
    }
    return await ownerRead(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
});
afterEach(async () => {
  cleanup();
  try {
    await network.idle();
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

const offersOf = (container: HTMLElement) =>
  JSON.parse(container.querySelector('script[type="application/ld+json"]')?.textContent ?? "{}")[
    "@graph"
  ][0].offers;

const createSearchParams = (params: ConstructorParameters<typeof URLSearchParams>[0]) =>
  new URLSearchParams(params);

type ServerComponent = (props: { children?: ReactNode }) => Promise<ReactNode>;
const isServerComponent = Schema.is(
  Schema.declare(
    (value): value is ServerComponent =>
      Object.prototype.toString.call(value) === "[object AsyncFunction]",
  ),
);
/** The sections the late cards put in place of the product's own, as the browser receives them. */
const findReplacement = async (node: ReactNode): Promise<ProductSections | null> => {
  if (Array.isArray(node)) {
    const found = await Promise.all(node.map(findReplacement));
    return found.find((sections) => sections !== null) ?? null;
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) {
    return null;
  }
  if (isValidElement<ProductSections>(node) && node.type === RefusedOffer) {
    return node.props;
  }
  // The one async server component here is the cards' own.
  const { type: component } = node;
  return await findReplacement(
    isServerComponent(component) ? await component(node.props) : node.props.children,
  );
};
let replacement = "";
/** What the first answer of the action says of the session, before any card arrives. */
let answeredRefused = false;

const renderPage = async (
  product: CatalogProduct,
  searchParams: { variant?: string; variantIds?: string } = {},
  cardsRefused: Response | null = null,
) => {
  const pathname = `/produkt/${product.slug}`;
  const request = nextRequest(`${network.origin}/cs${pathname}`, {
    headers: {
      cookie: prices ? "commerce-portal.session_token=fixture-only" : "",
      host: "shop.test",
      "x-akros-market-locale": "cs",
      "x-akros-store-path": pathname,
    },
  });
  const errors: unknown[] = [];
  const urlSearchParams = createSearchParams(searchParams);
  try {
    // React's server stream resolves the async page AND the real async CategoryBranch.
    // These cases guard server-rendered content, not hydration or purchase interactions.
    const html = await request.run(async () => {
      const { default: singletonRouter } = await import("next/router");
      const router = adaptForAppRouterInstance(singletonRouter);
      const localizedPathname = `/cs${pathname}`;
      const page = await ProductPage({
        params: Promise.resolve({ slug: product.slug }),
        searchParams: Promise.resolve(searchParams),
      });
      const render = async (content: ReactNode) =>
        await renderToReadableStream(
          <AppRouterContext.Provider value={router}>
            <PathnameContext.Provider value={localizedPathname}>
              <SearchParamsContext.Provider value={urlSearchParams}>
                <MarketProvider
                  market={{
                    ...unmarketedMarket,
                    ...(buysForCompany && { brand: "akros", business: true }),
                  }}
                >
                  <BrandProvider brand={toClientBrand(akros, "cs")}>
                    <CatalogProvider
                      snapshot={{
                        catalog: { homepageFeaturedProductIds: [], products: [] },
                        categories: {
                          categories: categories.filter(
                            (category) =>
                              category.parentId === undefined ||
                              category.parentId === null ||
                              category.parentId === "",
                          ),
                        },
                      }}
                    >
                      <CartProvider storage={null}>{content}</CartProvider>
                    </CatalogProvider>
                  </BrandProvider>
                </MarketProvider>
              </SearchParamsContext.Provider>
            </PathnameContext.Provider>
          </AppRouterContext.Provider>,
          {
            onError: (error) => {
              errors.push(error);
            },
          },
        );
      const stream = await render(page);
      await stream.allReady;
      const shell = await new Response(stream).text();
      if (prices) {
        expect(asked).toEqual([]);
        expect(shell.match(/<main\b/gu)).toHaveLength(1);
        try {
          expect(shell).toContain(personal.name);
          expect(shell).toContain("Načítám vaši cenu…");
          expect(shell).not.toMatch(
            /sf-variant-table__amount|sf-print-sheet|sf-product-detail__price-row|Koupit /u,
          );
        } finally {
          const ids = [...personal.detail.variants.map((variant) => variant.id), "extra"];
          prices.resolve(
            Response.json({
              outcome: "PRICED",
              prices: ids.map((variantId) => {
                if (cardUndecided && variantId === "extra") {
                  return { outcome: "PRICING_CONFLICT", variantId };
                }
                return completePriceAnswer
                  ? {
                      currencyCode: "CZK",
                      netAmount: "7.07",
                      outcome: "PRICE_FOUND",
                      priceGroupId: "group",
                      variantId,
                    }
                  : { outcome: "NO_APPLICABLE_PRICE", variantId };
              }),
            }),
          );
        }
        // The document's own card read reaches the owner before the browser asks for the prices.
        await expect
          .poll(() => cardReads, { timeout: 2000 })
          .toBe(heldCards?.at === "full" ? 2 : 1);
        const loading = page.props.loadAction();
        if (productGate !== null) {
          // The refused answer of the cards is here and read; the product's own is still held.
          await expect.poll(() => asked.length, { timeout: 2000 }).toBe(2);
          await delay(300);
          productGate.resolve(null);
        }
        const sections = await loading;
        answeredRefused = sections.sessionRefused;
        const rows: readonly object[] = isValidElement<{
          data: { tableVariants: readonly object[] };
        }>(sections.variants)
          ? sections.variants.props.data.tableVariants
          : [];
        // The browser gets the rows without the Catalog id their price and stock were asked with.
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.filter((row) => "catalogVariantId" in row)).toEqual([]);
        replacement = "";
        const offers = await render(
          <div>
            {sections.buying}
            {sections.variants}
            {sections.print}
            {sections.recommendations}
          </div>,
        );
        const [early, whole] = offers.tee();
        if (heldCards) {
          // The owner still holds the cards: the product's own price is on the page and can be bought.
          const decoder = new TextDecoder();
          const reader = early.getReader();
          let shown = "";
          while (!shown.includes("sf-print-sheet")) {
            // oxlint-disable-next-line no-await-in-loop -- A stream is read in its order.
            const { done, value } = await reader.read();
            expect(done).toBe(false);
            shown += decoder.decode(value, { stream: true });
          }
          expect(shown).toContain("7,07");
          expect(shown).toMatch(/Koupit /u);
          expect(shown).toContain('aria-busy="true"');
          expect(shown).not.toContain("/produkt/related");
          expect(asked).toEqual([personal.detail.variants.map((variant) => variant.id)]);
          heldCards.gate.resolve(cardsRefused);
        }
        await offers.allReady;
        const guest = await findReplacement(sections.recommendations);
        if (guest !== null) {
          const replaced = await render(
            <div>
              {guest.buying}
              {guest.variants}
              {guest.print}
            </div>,
          );
          await replaced.allReady;
          replacement = await new Response(replaced).text();
        }
        return shell + (await new Response(whole).text());
      }
      return shell;
    });
    if (errors.length) {
      throw new AggregateError(errors, "Product server render failed");
    }
    browser = new Window({ url: `${network.origin}/cs${pathname}` });
    const document = new browser.DOMParser().parseFromString(html, "text/html");
    const container = Schema.decodeUnknownSync(renderedElement)(document.body);
    screen = within(container);
    return { container };
  } finally {
    await request.close();
  }
};

const stubCustomerPrices = () => {
  const seller = activeMarketCatalog.markets[0].sellingLegalEntityRef.resourceId;
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", seller);
  rstest.stubEnv(
    "ONTOS_STOREFRONT_ERP_OFFERS",
    JSON.stringify({
      [seller]: {
        channelId: "B2C",
        currencyCode: "CZK",
        marketId: "cz",
        unitId: "44444444-4444-4444-8444-444444444444",
        unitQuantity: "1",
      },
    }),
  );
};

describe("product detail page", () => {
  it.each([
    { at: "card", fails: false },
    { at: "card", fails: true },
    { at: "full", fails: false },
    { at: "full", fails: true },
  ] as const)(
    "shows the customer's price of the product while the cards' $at read hangs (then fails: $fails)",
    async ({ at, fails }) => {
      completePriceAnswer = true;
      cardUndecided = false;
      asked.length = 0;
      cardReads = 0;
      clearSharedReads();
      stubCustomerPrices();
      prices = Promise.withResolvers<Response>();
      heldCards = { at, gate: Promise.withResolvers<Response | null>() };
      try {
        const { container } = await renderPage(
          personal,
          {},
          fails ? Response.json({ code: "unavailable" }, { status: 500 }) : null,
        );
        expect(container.querySelector("[data-sf-your-price]")).not.toBeNull();
        const card = container.querySelector('a[href*="/produkt/related"]')?.closest("article");
        if (fails && at === "card") {
          expect(card).toBeUndefined();
        } else {
          expect(card?.textContent.includes("Kč")).toBe(!fails);
          expect(card?.textContent.includes("Cena není dostupná")).toBe(fails);
        }
        expect(asked).toHaveLength(fails ? 1 : 2);
      } finally {
        heldCards.gate.resolve(null);
        heldCards = null;
        prices = null;
      }
    },
  );
  it.each([
    { complete: true, undecided: false },
    { complete: true, undecided: true },
    { complete: false, undecided: false },
  ])(
    "streams no public price and asks for the detail and the related cards apart (complete: $complete, card undecided: $undecided)",
    async ({ complete, undecided }) => {
      completePriceAnswer = complete;
      cardUndecided = undecided;
      asked.length = 0;
      cardReads = 0;
      clearSharedReads();
      stubCustomerPrices();
      prices = Promise.withResolvers<Response>();
      try {
        const visible = complete ? personal.detail.variants.slice(1) : personal.detail.variants;
        const { container } = await renderPage(
          personal,
          complete ? { variantIds: visible.map((v) => v.id).join(",") } : {},
        );
        expect(container.querySelector('script[type="application/ld+json"]')).toBeNull();
        expect(asked.toSorted((left, right) => right.length - left.length)).toEqual([
          visible.map((v) => v.id),
          ["extra"],
        ]);
        // The customer's prices never wait for the public cards: the document started their one read.
        expect(cardReads).toBe(1);
        // A failed price takes away only its own card's amount: the product keeps its price and purchase.
        const card = container.querySelector('a[href*="/produkt/related"]')?.closest("article");
        expect(card).not.toBeNull();
        expect(card?.textContent.includes("Cena není dostupná")).toBe(undecided);
        expect(card?.textContent.includes("Kč")).toBe(!undecided);
        if (complete) {
          expect(
            container.querySelector(".sf-variant-table__amount + small:not([data-sf-your-price])")
              ?.textContent,
          ).toContain("7,07");
          expect(container.querySelector("[data-sf-your-price]")).not.toBeNull();
          return;
        }
        // Pricing found no group price: the shared one stays and is never labelled as the customer's own.
        expect(container.querySelector(".sf-variant-table__amount")).not.toBeNull();
        expect(container.querySelector("[data-sf-your-price]")).toBeNull();
      } finally {
        prices = null;
      }
    },
  );
  it("shows a company's buyer the net price first, and a guest asked next the retail page", async () => {
    completePriceAnswer = true;
    cardUndecided = false;
    asked.length = 0;
    cardReads = 0;
    clearSharedReads();
    stubCustomerPrices();
    prices = Promise.withResolvers<Response>();
    buysForCompany = true;
    try {
      const buyer = await renderPage(personal);
      const main = buyer.container.querySelector(".sf-variant-table__amount")?.textContent;
      expect(main).toContain("7,07");
    } finally {
      buysForCompany = false;
      prices = null;
    }
    cleanup();
    const guest = await renderPage(personal);
    expect(guest.container.textContent).not.toContain("7,07");
    expect(guest.container.textContent).not.toContain(activeCompany.name);
    expect(guest.container.querySelector('script[type="application/ld+json"]')).not.toBeNull();
  });
  it("shows the public prices of the product and its cards to a session that has ended", async () => {
    asked.length = 0;
    cardReads = 0;
    clearSharedReads();
    stubCustomerPrices();
    prices = Promise.withResolvers<Response>();
    sessionEnded = "both";
    try {
      const { container } = await renderPage(personal);
      expect(asked).toHaveLength(2);
      expect(container.querySelector(".sf-variant-table__amount")).not.toBeNull();
      expect(container.querySelector("[data-sf-your-price]")).toBeNull();
      const card = container.querySelector('a[href*="/produkt/related"]')?.closest("article");
      expect(card?.textContent).toContain("Kč");
    } finally {
      sessionEnded = null;
      prices = null;
    }
  });
  it.each(["cards", "product"] as const)(
    "shows one generation of guest prices when the portal refuses only the question of the %s",
    async (refused) => {
      completePriceAnswer = true;
      cardUndecided = false;
      asked.length = 0;
      cardReads = 0;
      clearSharedReads();
      stubCustomerPrices();
      prices = Promise.withResolvers<Response>();
      sessionEnded = refused;
      try {
        const { container } = await renderPage(personal);
        expect(asked).toHaveLength(2);
        const card = container.querySelector('a[href*="/produkt/related"]')?.closest("article");
        expect(card?.textContent).toContain("Kč");
        expect(card?.textContent).not.toContain("7,07");
        expect(card?.querySelector("[data-sf-your-price]")).toBeNull();
        if (refused === "product") {
          // Nothing personal was shown, and the later personal answer of the cards is not either.
          expect(container.textContent).not.toContain("7,07");
          expect(replacement).toBe("");
          return;
        }
        // The cards bring the whole product at a guest's prices: table, purchase and print.
        expect(replacement).toMatch(/sf-variant-table__amount/u);
        expect(replacement).toMatch(/Koupit /u);
        expect(replacement).toContain("sf-print-sheet");
        expect(replacement).not.toContain("7,07");
        expect(replacement).not.toContain("data-sf-your-price");
      } finally {
        sessionEnded = null;
        prices = null;
      }
    },
  );
  it("answers with a guest's product at once when its cards were refused before its own price came", async () => {
    completePriceAnswer = true;
    cardUndecided = false;
    asked.length = 0;
    cardReads = 0;
    clearSharedReads();
    stubCustomerPrices();
    prices = Promise.withResolvers<Response>();
    sessionEnded = "cards";
    productGate = Promise.withResolvers<null>();
    try {
      const { container } = await renderPage(personal);
      expect(answeredRefused).toBe(true);
      // No personal amount is ever sent, so nothing has to be replaced when the cards arrive, or never do.
      expect(container.textContent).not.toContain("7,07");
      expect(container.querySelector("[data-sf-your-price]")).toBeNull();
      expect(container.querySelector(".sf-variant-table__amount")).not.toBeNull();
      expect(container.querySelector(".sf-print-sheet")).not.toBeNull();
      expect(replacement).toBe("");
    } finally {
      productGate.resolve(null);
      productGate = null;
      sessionEnded = null;
      prices = null;
    }
  });
  it("keeps the customer's price of the product when the cards are undecided, not refused", async () => {
    completePriceAnswer = true;
    cardUndecided = true;
    asked.length = 0;
    cardReads = 0;
    clearSharedReads();
    stubCustomerPrices();
    prices = Promise.withResolvers<Response>();
    try {
      const { container } = await renderPage(personal);
      expect(replacement).toBe("");
      expect(container.querySelector("[data-sf-your-price]")).not.toBeNull();
    } finally {
      cardUndecided = false;
      prices = null;
    }
  });
  it("describes available dimensions in page and social metadata when no copy exists", async () => {
    const request = nextRequest("https://shop.test/cs/produkt/vruty-din-7997", {
      headers: { host: "shop.test" },
    });
    try {
      const metadata = await request.run(() =>
        generateMetadata({
          params: Promise.resolve({ slug: screws.slug }),
          searchParams: Promise.resolve({}),
        }),
      );
      const description = `${screws.name}. Průměr: 3–6 mm. Délka: 16–120 mm. Na výběr 3 varianty. Kód produktu: ${screws.sku}.`;
      expect(metadata).toMatchObject({ description, openGraph: { description } });
    } finally {
      await request.close();
    }
  });

  it("publishes the unfiltered catalog facts and breadcrumbs without exposing markup or a misleading group price", async () => {
    const { container } = await renderPage(screws, { variantIds: smallest.id });
    const script = container.querySelector('script[type="application/ld+json"]');
    expect(script?.textContent).not.toContain("</script>");
    const url = "https://shop.test/cs/produkt/vruty-din-7997";
    const graph = JSON.parse(script?.textContent ?? "null");
    expect(graph).toMatchObject({
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "Product", name: screws.name, url },
        {
          "@type": "BreadcrumbList",
          itemListElement: expect.arrayContaining([
            expect.objectContaining({ item: "https://shop.test/cs", position: 1 }),
            expect.objectContaining({ item: url, name: screws.name }),
          ]),
        },
      ],
    });
    expect(script?.textContent).not.toContain('"offers"');
    expect(container.querySelector("#description-title")?.parentElement?.textContent).toContain(
      "3–6 mm",
    );
    expect(container.querySelectorAll("h1")).toHaveLength(1);
  });

  it("publishes the prices the page shows a guest as offers", async () => {
    const group = await renderPage(withVariants);
    const shown = Array.from(
      group.container.querySelectorAll(".sf-variant-table__amount"),
      (amount) =>
        Number(amount.textContent.split("Kč")[0].replaceAll(/\s/gu, "").replace(",", ".")),
    );
    expect(shown).toHaveLength(withVariants.detail.variants.length);
    expect(offersOf(group.container)).toEqual({
      "@type": "AggregateOffer",
      availability: "https://schema.org/InStock",
      highPrice: Math.max(...shown).toFixed(2),
      lowPrice: Math.min(...shown).toFixed(2),
      offerCount: shown.length,
      priceCurrency: "CZK",
    });
    cleanup();
    const single = await renderPage(plain);
    expect(offersOf(single.container)).toMatchObject({
      "@type": "Offer",
      price: (plain.priceMinor / 100).toFixed(2),
      priceCurrency: "CZK",
    });
  });

  it("publishes no offers while a variant search narrows the table", async () => {
    const [{ sku }] = withVariants.detail.variants;
    const narrowed = await renderPage(withVariants, { variant: sku });
    expect(within(screen.getByRole("table")).getAllByRole("row").length).toBeLessThan(
      withVariants.detail.variants.length + 1,
    );
    expect(offersOf(narrowed.container)).toBeUndefined();
    cleanup();
    // A search no variant matches leaves the whole table, and so its offers.
    const whole = await renderPage(withVariants, { variant: "neexistuje" });
    expect(offersOf(whole.container)).toMatchObject({
      offerCount: withVariants.detail.variants.length,
    });
  });

  it("exposes every owner variant for purchase", async () => {
    const { container } = await renderPage(withVariants);
    const main = within(screen.getByRole("main"));
    expect(main.getByRole("heading", { level: 1, name: withVariants.name })).toBeTruthy();
    const table = within(main.getByRole("table"));
    expect(table.getAllByRole("row")).toHaveLength(withVariants.detail.variants.length + 1);
    expect(table.getAllByRole("button", { name: /^Koupit /u }).length).toBeGreaterThanOrEqual(
      withVariants.detail.variants.length,
    );
    expect(container.querySelector('a[href="/cs/doprava-a-platba"]')).not.toBeNull();
  });

  it("narrows the table to a shared variant selection and reports a vanished one", async () => {
    const [first] = withVariants.detail.variants;
    await renderPage(withVariants, { variantIds: `${first.id},gone` });
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByRole("cell", { name: first.sku })).toBeTruthy();
    expect(screen.getByText(/Část sdílených variant již není v katalogu/u)).toBeTruthy();
    cleanup();
    await renderPage(withVariants, { variantIds: "gone" });
    expect(screen.getByText("Sdílené varianty již nejsou v katalogu.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows a package size only per variant, never the cheapest variant's as the product's", async () => {
    await renderPage(packed, { variantIds: `${large.id},${small.id}` });
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    for (const [sku, amount] of [
      [large.sku, "500"],
      [small.sku, "100"],
    ]) {
      const row = within(table).getByRole("cell", { name: sku }).closest("tr");
      expect(row?.textContent).toContain(`(${amount} ks)`);
    }
    expect(screen.queryByText("Počet v balení")).toBeNull();
  });

  it("shows the source weight and the purchase form of a product without variants", async () => {
    await renderPage(plain);
    expect(screen.getByText("0,0034 kg")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Koupit" })).toBeTruthy();
  });

  it("hides the purchase of a product without variants behind a vanished shared selection", async () => {
    await renderPage(plain, { variantIds: "gone" });
    expect(screen.getByText("Sdílené varianty již nejsou v katalogu.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Koupit" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "Zobrazit aktuální produkt" }).getAttribute("href"),
    ).toBe(`/cs/produkt/${plain.slug}`);
  });
});
