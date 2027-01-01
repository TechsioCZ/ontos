import { Window } from "happy-dom";
import { Suspense } from "react";
import { prerender } from "react-dom/static.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { expect, it, rstest } from "@rstest/core";
import HomePage, { generateMetadata } from "@/app/(home)/page";
import { GET } from "@/app/api/ontos/ready/route";
import { getBrand } from "@/brand";
import { CartProvider } from "@/features/cart/cart-provider";
import { register } from "@/instrumentation";
import { clearSharedReads } from "@/ontos/shared-read";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { StorefrontProviders } from "../support/storefront";
import { suggestionRow } from "../support/suggestion-fixture";

const homeRequest = (origin: string, sent: Readonly<Record<string, string>> = {}) =>
  nextRequest(`${origin}/cs`, {
    headers: { ...sent, host: new URL(origin).host, "x-akros-market-locale": "cs" },
  });

/** The real landing as Next streams it: behind `(home)/loading.tsx`, with status 200 also when its products fail. */
const landing = async (origin: string, sent?: Readonly<Record<string, string>>) => {
  const context = homeRequest(origin, sent);
  try {
    return await context.run(async () => {
      const { default: singletonRouter } = await import("next/router");
      const router = adaptForAppRouterInstance(singletonRouter);
      const { prelude } = await prerender(
        <AppRouterContext.Provider value={router}>
          <StorefrontProviders>
            <CartProvider storage={null}>
              <Suspense fallback="Loading">{await HomePage()}</Suspense>
            </CartProvider>
          </StorefrontProviders>
        </AppRouterContext.Provider>,
        { onError: () => {}, progressiveChunkSize: Number.MAX_SAFE_INTEGER },
      );
      return await new Response(prelude).text();
    });
  } finally {
    await context.close();
  }
};

const landingOwners = (failing: () => boolean, catalog = activeMarketCatalog) =>
  ownerDouble((owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(catalog);
    }
    return failing()
      ? Response.json({ code: "unavailable" }, { status: 500 })
      : Response.json({
          categories: [],
          homepageFeaturedProductIds: [],
          market: catalogMarket,
          products: [],
          revision: 1,
          suggestions: [suggestionRow({ id: "vrut", name: "Vrut", sku: "V" })],
          total: 1,
        });
  });

it("exposes only the initial AKROS banner to assistive technology before hydration", async () => {
  const network = await serveHttp(landingOwners(() => false));
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
  stubStorefrontClient();
  const browser = new Window();
  try {
    const html = await landing("https://retail.test");
    const page = new browser.DOMParser().parseFromString(html, "text/html");
    const slides = page.querySelectorAll('[data-sf-home-carousel] [data-part="item"]');
    const banners = getBrand().carousel;
    expect(slides).toHaveLength(banners.length);
    const first = slides[0].querySelector("img");
    expect(first?.getAttribute("alt")).toBe(banners[0].alt.cs);
    expect(first?.closest('[aria-hidden="true"], [inert], [hidden]')).toBeNull();
    for (const slide of [...slides].slice(1)) {
      expect(slide.getAttribute("aria-hidden")).toBe("true");
      expect(slide.hasAttribute("inert")).toBe(true);
    }
  } finally {
    await browser.happyDOM.close();
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
});

it.each([
  { brand: "akros", host: "retail.test", retail: true },
  { brand: "akros", host: "business.test", retail: false },
  { brand: "sroubshop", host: "other.test", retail: false },
])("publishes AKROS social cards and linked identities only on retail: $host", async (site) => {
  const catalog = {
    ...activeMarketCatalog,
    associations: activeMarketCatalog.associations.flatMap((entry) => [
      entry,
      {
        ...entry,
        channel: "B2B",
        storefrontRef: { ...entry.storefrontRef, appId: "akros-b2b" },
      },
    ]),
  };
  const network = await serveHttp(landingOwners(() => false, catalog));
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("STOREFRONT_BRAND", site.brand);
  rstest.stubEnv("AKROS_B2B_HOSTS", "business.test");
  rstest.stubEnv("AKROS_B2B_CLIENT_ID", "company-test-client");
  rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "company-test-secret");
  stubStorefrontClient();
  const origin = `https://${site.host}`;
  const context = homeRequest(origin);
  const browser = new Window();
  try {
    const metadata = await context.run(generateMetadata);
    const page = new browser.DOMParser().parseFromString(await landing(origin), "text/html");
    expect(page.querySelector("#featured-title")).not.toBeNull();
    const scripts = page.querySelectorAll('script[type="application/ld+json"]');
    if (!site.retail) {
      expect(metadata).toEqual({});
      expect(scripts).toHaveLength(0);
      return;
    }
    const brand = getBrand();
    const url = `${origin}/cs`;
    const preview = {
      description: brand.metadata.description.cs,
      images: [{ alt: expect.any(String), url: `${origin}/akros/home/carousel/67500399600e5.jpg` }],
      title: brand.metadata.defaultTitle.cs,
    };
    expect(metadata).toMatchObject({
      openGraph: { ...preview, siteName: "AKROS", type: "website", url },
      twitter: { ...preview, card: "summary_large_image" },
    });
    expect(scripts).toHaveLength(1);
    const publisher = { "@id": `${url}#organization` };
    expect(JSON.parse(scripts[0].textContent)).toMatchObject({
      "@context": "https://schema.org",
      "@graph": expect.arrayContaining([
        expect.objectContaining({
          "@type": "WebSite",
          inLanguage: "cs",
          name: "AKROS",
          publisher,
          url,
        }),
        expect.objectContaining({
          ...publisher,
          "@type": "Organization",
          email: "akros@akros.cz",
          identifier: "00536792",
          legalName: brand.legalName,
          logo: `${origin}/akros/logo-akros.svg`,
          telephone: "+420737591849",
          url,
          vatID: "CZ00536792",
        }),
      ]),
    });
  } finally {
    await context.close();
    await browser.happyDOM.close();
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
});

it("does not take traffic while Merchandise fails behind a landing that answers 200, and does once it answers", async () => {
  let failing = true;
  const statuses: number[] = [];
  const asked: number[] = [];
  const owners = landingOwners(() => failing);
  const network = await serveHttp(async (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/cs") {
      asked.push(performance.now());
      const page = new Response(await landing(url.origin));
      statuses.push(page.status);
      return page;
    }
    if (url.pathname === "/api/ontos/search") {
      return Response.json({ items: [], total: 0 });
    }
    return url.pathname.startsWith("/cs/") ? new Response("<html></html>") : await owners(request);
  });
  rstest.stubEnv("NEXT_RUNTIME", "nodejs");
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("PORT", new URL(network.origin).port);
  stubStorefrontClient();
  // However old the process gets.
  rstest.spyOn(process, "uptime").mockReturnValue(170);
  try {
    await register();
    await rstest.waitFor(() => expect(statuses).toHaveLength(2), { timeout: 20_000 });
    expect(statuses).toEqual([200, 200]);
    // OntOS is not flooded while it is away.
    expect(asked[1] - asked[0]).toBeGreaterThan(4900);
    expect(GET().status).toBe(503);
    failing = false;
    await rstest.waitFor(() => expect(GET().status).toBe(200), { timeout: 20_000 });
  } finally {
    rstest.restoreAllMocks();
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
}, 60_000);

it("opens the shop before it reads the landing's variant records, which its own visit alone asks for", async () => {
  Reflect.deleteProperty(globalThis, "ontosLandingAnswered");
  Reflect.deleteProperty(globalThis, "ontosSearchAnswered");
  clearSharedReads();
  const seller = activeMarketCatalog.markets[0].sellingLegalEntityRef.resourceId;
  /** Whether the shop was open at each read of variant records. */
  const openAtRecords: number[] = [];
  const unanswered = Promise.withResolvers<null>();
  const owners = ownerDouble(async (owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(activeMarketCatalog);
    }
    if (JSON.stringify(owner.query).includes('"fields":"full"')) {
      openAtRecords.push(GET().status);
      await unanswered.promise;
    }
    return Response.json({
      categories: [],
      homepageFeaturedProductIds: ["group"],
      market: catalogMarket,
      products: [
        {
          active: true,
          catalogProductId: "11111111-1111-4111-8111-111111111111",
          grossPriceMinor: 121,
          id: "group",
          imageSrc: "/photo.jpg",
          name: "Group",
          slug: "group",
          variantSummary: { count: 2, minGrossPriceMinor: 121 },
          vatRate: 21,
        },
      ],
      revision: 1,
      suggestions: [suggestionRow({ id: "vrut", name: "Vrut", sku: "V" })],
      total: 1,
    });
  });
  const visited: string[] = [];
  const network = await serveHttp(async (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/ontos/search") {
      return Response.json({ items: [], total: 0 });
    }
    if (!url.pathname.startsWith("/cs")) {
      return await owners(request);
    }
    visited.push(url.pathname);
    return new Response(
      url.pathname === "/cs"
        ? await landing(url.origin, Object.fromEntries(request.headers))
        : "<html></html>",
    );
  });
  rstest.stubEnv("NEXT_RUNTIME", "nodejs");
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("PORT", new URL(network.origin).port);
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
  stubStorefrontClient();
  rstest.spyOn(process, "uptime").mockReturnValue(10);
  try {
    // A guest's landing of the same shop reads none.
    expect(await landing(network.origin)).toContain("data-catalog-answered");
    expect(openAtRecords).toEqual([]);
    rstest.resetModules();
    const instrumentation = await import("@/instrumentation");
    await instrumentation.register();
    await rstest.waitFor(() => expect(openAtRecords).toHaveLength(1), { timeout: 20_000 });
    expect(openAtRecords).toEqual([200]);
    expect(visited.filter((path) => path === "/cs")).toHaveLength(2);
  } finally {
    unanswered.resolve(null);
    rstest.restoreAllMocks();
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
}, 60_000);
