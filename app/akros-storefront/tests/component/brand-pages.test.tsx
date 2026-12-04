import "next/dist/client/app-bootstrap";
import { Schema } from "effect";
import { constVoid } from "effect/Function";
import type { ReactElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRouter } from "../support/router";
import { generateMetadata as storefrontMetadata } from "@/app/storefront-metadata";
import { loadLayoutMetadata } from "../support/layout-metadata";

import { CatalogProvider } from "@/ontos/catalog-provider";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { getBrand, toClientBrand } from "@/brand";
import { BrandProvider } from "@/brand/brand-context";
import { CartProvider } from "@/features/cart/cart-provider";
import { MarketGatePage } from "@/ontos/market-pages";
import { MarketProvider } from "@/ontos/market-context";
import type { ClientMarket } from "@/ontos/market-context";
import { Unavailable } from "@/ontos/unavailable";
import { dictionaryFor } from "@/i18n";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { CatalogSidebar } from "@/components/catalog-sidebar";
import HomePage from "@/app/page";
import AboutPage from "@/app/o-nas/page";
import ContactsPage from "@/app/kontakty/page";
import TermsPage from "@/app/obchodni-podminky/page";
import PrivacyPage from "@/app/gdpr/page";
import ClaimsPage from "@/app/reklamace/page";
import PartnerPage from "@/app/partnersky-program/page";
import FaqPage from "@/app/faq/page";
import BlogPage from "@/app/blog/page";
import NewsPage from "@/app/novinky-a-akce/page";
import LoginPage from "@/app/prihlaseni/page";
import ShippingPage from "@/app/doprava-a-platba/page";
import ManufacturingPage, {
  generateMetadata as manufacturingMetadata,
} from "@/app/kategorie/akroscz-vyroba/page";
import NotFoundPage from "@/app/not-found";
import GlobalError from "@/app/global-error";

// Owner-supplied labels are language-neutral so the entire rendered page, including cards, is checked.
const categories = [
  { hasChildren: true, id: "din", name: "DIN", parentId: null, position: 1, slug: "din" },
  {
    hasChildren: false,
    id: "din-7997",
    name: "DIN 7997",
    parentId: "din",
    position: 1,
    slug: "din-7997",
  },
];
const snapshot = {
  catalog: { homepageFeaturedProductIds: [], products: [] },
  categories: { categories },
};
const featuredProduct = {
  availability: "IN_STOCK",
  categoryId: "din-7997",
  currentPriceMinor: 1000,
  featuredPosition: 1,
  grossPriceMinor: 1200,
  id: "m6",
  name: "M6",
  sku: "M6",
  slug: "m6",
  stockOnHand: 10,
  unit: "mm",
};

// The proxy's locale header is real Next request input, not a replacement of next/headers.
const request = { locale: "cs" };
const locales = ["cs", "sk", "en", "pl"];
const seller = { resourceId: "71000000-0000-4000-8000-000000000024" };
const marketId = (locale: string) =>
  `71000000-0000-4000-8000-0000000000${locales.indexOf(locale) + 30}`;
const period = { startsAt: "2020-01-01T00:00:00.000Z" };
const gatewayContext = JSON.stringify({
  apiBaseUrl: "/shell-super-app-api/brand-pages",
  compositionRevision: "a".repeat(64),
  expiresAt: 4_000_000_000_000,
  token: "brand-pages-contract",
});
const parseGatewayAudience = Schema.decodeUnknownSync(Schema.Struct({ audience: Schema.String }));
const parseMerchandiseRead = Schema.decodeUnknownSync(
  Schema.Struct({
    query: Schema.Struct({
      view: Schema.Struct({
        storefrontCatalog: Schema.optionalKey(
          Schema.Struct({
            featured: Schema.optionalKey(Schema.Boolean),
            marketId: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    }),
  }),
);
let network: Awaited<ReturnType<typeof serveHttp>>;

beforeAll(async () => {
  network = await serveHttp(async (incoming) => {
    if (new URL(incoming.url).pathname !== "/shell-super-app-api/auth/api-key/gateway-read") {
      return Response.json({ error: "Unexpected endpoint" }, { status: 404 });
    }
    const body: unknown = await incoming.json();
    const { audience } = parseGatewayAudience(body);
    if (audience === "commerce-market-catalog") {
      return Response.json(
        {
          associations: locales.map((locale) => ({
            channel: "B2C",
            effectivePeriod: period,
            marketRef: { resourceId: marketId(locale) },
            sellingLegalEntityRef: seller,
            storefrontRef: { appId: "akros-storefront", tenantId: "brand-pages" },
          })),
          markets: locales.map((locale) => ({
            effectivePeriod: period,
            lifecycle: "ACTIVE",
            marketCode: `SHOP-${locale}`,
            marketRef: { resourceId: marketId(locale) },
            sellingLegalEntityRef: seller,
            supportedLocales: [locale],
          })),
        },
        { headers: { "x-ontos-gateway-context": gatewayContext } },
      );
    }
    if (audience !== "merchandise") {
      return Response.json({ error: "Unexpected audience" }, { status: 400 });
    }
    const { query } = parseMerchandiseRead(body);
    const { storefrontCatalog } = query.view;
    const locale = locales.find((value) => marketId(value) === storefrontCatalog?.marketId) ?? "cs";
    return Response.json(
      {
        categories,
        checkout: {
          carrierTrackingAvailable: false,
          paymentAvailable: false,
          shippingMethods: [{ id: "ppl", priceMinor: 12_900, title: "PPL" }],
        },
        market: {
          configured: true,
          currency: locale === "cs" ? "CZK" : "EUR",
          marketCode: `SHOP-${locale}`,
          marketId: marketId(locale),
        },
        products:
          storefrontCatalog?.featured === true
            ? [{ ...featuredProduct, currency: locale === "cs" ? "CZK" : "EUR" }]
            : [],
      },
      { headers: { "x-ontos-gateway-context": gatewayContext } },
    );
  });
});
afterAll(async () => {
  await network.close();
});

const inRequest = async <T,>(operation: () => T): Promise<Awaited<T>> => {
  const context = nextRequest(`https://shop.test/${request.locale}`, {
    headers: {
      host: "shop.test",
      "x-akros-market-locale": request.locale,
      "x-forwarded-proto": "https",
    },
  });
  try {
    return await context.run(operation);
  } finally {
    await context.close();
  }
};
const generateMetadata = () => inRequest(() => storefrontMetadata());

const market = (locale: string): ClientMarket => ({
  configured: true,
  currency: locale === "cs" ? "CZK" : "EUR",
  formatLocale: locale,
  live: [],
  locale,
  marketCode: "SHOP",
});

const html = (page: ReactElement, locale = "cs") => {
  const { container } = render(
    <NextRouter>
      <BrandProvider brand={toClientBrand(getBrand(), locale)}>
        <MarketProvider market={market(locale)}>
          <CatalogProvider snapshot={snapshot}>
            <CartProvider storage={null}>{page}</CartProvider>
          </CatalogProvider>
        </MarketProvider>
      </BrandProvider>
    </NextRouter>,
  );
  return container.getHTML();
};

/** Editorial pages of the storefront (the ones translated per language). */
const contentPages: [string, () => Promise<ReactElement> | ReactElement][] = [
  ["home", () => HomePage()],
  ["o-nas", () => AboutPage()],
  ["obchodni-podminky", () => TermsPage()],
  ["gdpr", () => PrivacyPage()],
  ["reklamace", () => ClaimsPage()],
  ["partnersky-program", () => PartnerPage()],
  ["faq", () => FaqPage()],
  ["blog", () => BlogPage()],
  ["novinky-a-akce", () => NewsPage()],
  ["doprava-a-platba", () => ShippingPage()],
];

const pages: [string, () => Promise<ReactElement> | ReactElement][] = [
  ...contentPages,
  ["kontakty", () => ContactsPage({ searchParams: Promise.resolve({}) })],
  ["prihlaseni", () => LoginPage()],
  ["404", () => <NotFoundPage />],
];

/** Czech-only letters: a Slovak or English page never shows them (branch and address data excepted). */
const czechOnlyLetters = /[ěřůĚŘŮ]/u;
const czechSnippets = (markup: string) =>
  markup.match(new RegExp(`.{0,30}${czechOnlyLetters.source}.{0,20}`, "gu")) ?? [];

beforeEach(() => {
  request.locale = "cs";
  browserAt(network.origin);
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  vi.stubEnv("ONTOS_AKROS_STOREFRONT_API_KEY", "brand-pages-test-key");
  vi.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", seller.resourceId);
});
afterEach(async () => {
  cleanup();
  await network.idle();
  vi.unstubAllEnvs();
});

describe("ŠroubShop brand (STOREFRONT_BRAND=sroubshop)", () => {
  beforeEach(() => vi.stubEnv("STOREFRONT_BRAND", "sroubshop"));

  it.each(["cs", "sk", "en", "pl"])(
    "renders header, sidebar and footer chrome (%s) without AKROS",
    (locale) => {
      const markup = html(
        <>
          <SiteHeader />
          <CatalogSidebar categories={categories} />
          <SiteFooter />
        </>,
        locale,
      );
      expect(markup).toContain("ŠroubShop");
      expect(markup).toContain("mailto:eshop@sroubarna.demo");
      expect(markup).not.toMatch(/akros/iu);
    },
  );

  it.each(pages)("renders the %s page in the shop chrome without AKROS", async (_name, page) => {
    const markup = html(await inRequest(page));
    expect(markup).toContain("ŠroubShop");
    expect(markup).not.toMatch(/akros/iu);
  });

  it.each(["sk", "en"].flatMap((locale) => pages.map(([name, page]) => ({ locale, name, page }))))(
    "renders $name in $locale without AKROS or Czech-only letters",
    async ({ locale, name, page }) => {
      request.locale = locale;
      const markup = html(await inRequest(page), locale);
      expect({ akros: /akros/iu.test(markup), name }).toEqual({ akros: false, name });
      expect({ czech: czechSnippets(markup), name }).toEqual({ czech: [], name });
    },
  );

  it("answers 404 for the AKROS manufacturing page", async () => {
    await expect(inRequest(() => ManufacturingPage())).rejects.toThrow(
      "NEXT_HTTP_ERROR_FALLBACK;404",
    );
    expect(await inRequest(() => manufacturingMetadata())).toEqual({});
  });

  it("writes the document metadata for the shop", async () => {
    const layoutMetadata = await loadLayoutMetadata();
    const metadata = await inRequest(() => layoutMetadata());
    expect(metadata).toMatchObject({
      icons: { icon: { url: "/sroubshop/icon.svg" } },
      title: { default: "ŠroubShop | Spojovací a nerezový materiál", template: "%s | ŠroubShop" },
    });
    expect(JSON.stringify(metadata)).not.toMatch(/akros/iu);
  });

  it("names the shop on the market gate and error pages", () => {
    const gate = render(
      <MarketGatePage
        brandName={getBrand().name}
        dictionary={dictionaryFor("sk")}
        kind="unknown"
        live={[]}
      />,
    ).container.getHTML();
    expect(gate).toContain("ŠroubShop");
    const error = render(
      <Unavailable reset={constVoid} storeName="ŠroubShop" />,
    ).container.getHTML();
    expect(`${gate}${error}`).not.toMatch(/akros/iu);
  });
});

describe("AKROS brand (default)", () => {
  beforeEach(() => {
    vi.stubEnv("STOREFRONT_BRAND", process.env.STOREFRONT_BRAND);
    delete process.env.STOREFRONT_BRAND;
  });

  it("keeps the AKROS logo, contacts, production links and metadata", async () => {
    const markup = html(
      <>
        <SiteHeader />
        <CatalogSidebar categories={categories} />
        <SiteFooter />
      </>,
    );
    expect(markup).toContain("logo-akros.png");
    expect(markup).toContain("akros%2Ffooter%2Flogo.png");
    expect(markup).toContain('href="tel:+420737591849"');
    expect(markup).toContain('href="mailto:akros@akros.cz"');
    // Production is reached from the catalogue sidebar; the utility bar lists informational pages only.
    expect(markup).toContain('href="https://www.akroscz.cz/"');
    expect(markup).toContain("Copyright (c) 2014–2026 AKROS b2c");
    expect(await generateMetadata()).toMatchObject({
      description:
        "E-shop AKROS s nerezovým, hutním a spojovacím materiálem v prezentačním prostředí OntOS.",
      title: { default: "AKROS | Nerezový a spojovací materiál", template: "%s | AKROS" },
    });
  });

  it("keeps the AKROS content pages", async () => {
    expect(html(await inRequest(() => AboutPage()))).toContain(
      "Společnost AKROS, s.r.o. se specializuje",
    );
    expect(
      html(await inRequest(() => ContactsPage({ searchParams: Promise.resolve({}) }))),
    ).toContain("Chřibská 207/41");
    expect(html(await inRequest(() => ManufacturingPage()))).toContain(
      "AKROS CZ nabízí zakázkovou výrobu",
    );
    expect(html(await inRequest(() => TermsPage()))).toContain(
      "Zkrácené informace pro prezentační e-shop AKROS.",
    );
    const home = html(await inRequest(() => HomePage()));
    expect(home).toContain("Vítejte v internetovém obchodě společnosti AKROS");
    expect(home).toContain('href="/cs/produkt/m6"');
  });

  it.each(["sk", "en"])("serves the translated AKROS headings in %s", async (locale) => {
    request.locale = locale;
    expect(html(await inRequest(() => AboutPage()), locale)).toContain("AKROS, s.r.o.");
    expect(html(await inRequest(() => TermsPage()), locale)).toContain("AKROS");
    expect(html(await inRequest(() => ManufacturingPage()), locale)).toMatch(
      /AKROS CZ (?:výroba|manufacturing)/u,
    );
  });

  it.each(
    ["sk", "en"].flatMap((locale) => contentPages.map(([name, page]) => ({ locale, name, page }))),
  )("renders $name in $locale without Czech-only letters", async ({ locale, name, page }) => {
    request.locale = locale;
    const markup = html(await inRequest(page), locale);
    expect({ czech: czechSnippets(markup), name }).toEqual({ czech: [], name });
  });

  it("shows no brand when the root layout itself failed", () => {
    const markup = render(<GlobalError reset={constVoid} />, {
      container: document.createElement("html"),
    }).container.getHTML();
    expect(markup).not.toMatch(/akros|šroubshop/iu);
  });
});
