import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { proxy as marketProxy } from "@/proxy";
import { serveHttp } from "../support/http";
import {
  TEST_ACCESS_TOKEN,
  ownerDouble,
  relayedCalls,
  stubStorefrontClient,
} from "../support/owner-relay";
import { nextRequest } from "../support/next-request";

const origin = "https://store.test";
/** `šroub M16 x 40,(imbus + hr.), ISO 4027/A2`, SKU 10091400160040. */
const hexSocketId = "item-9476";
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const appId = "akros-storefront";
const effectivePeriod = { startsAt: "2000-01-01T00:00:00.000Z" };
const markets = [
  { lifecycle: "ACTIVE", locale: "cs" },
  { lifecycle: "ACTIVE", locale: "sk" },
  { lifecycle: "ACTIVE", locale: "en" },
  { lifecycle: "SUSPENDED", locale: "pl" },
].map(({ lifecycle, locale }, index) => ({
  effectivePeriod,
  lifecycle,
  marketCode: locale.toUpperCase(),
  marketRef: { resourceId: `72000000-0000-4000-8000-00000000000${index}` },
  sellingLegalEntityRef: { resourceId: legalEntityId },
  supportedLocales: [locale],
}));
const catalog = {
  associations: markets.map(({ marketRef, sellingLegalEntityRef }) => ({
    channel: "B2C",
    effectivePeriod,
    marketRef,
    sellingLegalEntityRef,
    storefrontRef: { appId, tenantId: "market-proxy-test" },
  })),
  markets,
};

let network: Awaited<ReturnType<typeof serveHttp>>;
let proxy: typeof marketProxy;
let ownerUnavailable = false;
const run = async (path: string, headers: Record<string, string> = {}) => {
  const context = nextRequest(new URL(path, origin).href, { headers });
  try {
    return await context.run(() => proxy(context.request));
  } finally {
    await context.close();
    await network.idle();
  }
};
const rewrite = (response: Response) => response.headers.get("x-middleware-rewrite");
const forwarded = (response: Response, header: string) =>
  response.headers.get(`x-middleware-request-${header}`);
const expectOwnerRequests = async () => {
  await network.idle();
  for (const read of await relayedCalls(network.requests)) {
    expect(read).toMatchObject({
      authorization: `Bearer ${TEST_ACCESS_TOKEN}`,
      method: "POST",
      owner: "commerce-market-catalog",
      query: { at: expect.any(String) },
      readName: "current-market-catalog",
    });
  }
};

beforeEach(async () => {
  // Each proxy invocation has its own owner operation, separate from a later render.
  rstest.resetModules();
  ownerUnavailable = false;
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  // Match next.config.ts: preserve the real receiving URL in NextRequest.
  rstest.stubEnv("__NEXT_NO_MIDDLEWARE_URL_NORMALIZE", "1");
  network = await serveHttp(
    ownerDouble(() =>
      ownerUnavailable
        ? Response.json({ code: "owner_unavailable" }, { status: 500 })
        : Response.json(catalog),
    ),
  );
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", appId);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  ({ proxy } = await import("@/proxy"));
});

afterEach(async () => {
  try {
    await expectOwnerRequests();
  } finally {
    try {
      await network.close();
    } finally {
      rstest.unstubAllEnvs();
    }
  }
});

describe("market routing proxy", () => {
  describe("AKROS, which sells only in Czechia", () => {
    beforeEach(() => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
    });

    it("serves the public mail logo without a market redirect or a customer session", async () => {
      const image = await run("/data/upload/images/assets/logo-1.png");
      expect(rewrite(image)).toBe(`${origin}/akros/logo-akros.png`);
      expect(await relayedCalls(network.requests)).toHaveLength(0);
    });

    it.each([
      [
        "/srouby-se-sestihrannou-hlavou-din-933-a2?utm_source=x",
        "/cs/produkt/srouby-se-sestihrannou-hlavou-din-933-a2?utm_source=x",
      ],
      // Its name says ISO 4027 now; the address still says DIN 914.
      [
        "/sroub-m16-x-40-imbus-hr-din-914-a2?a=1&b=%2F",
        `/cs/produkt/srouby-staveci-s-vnitrnim-sestihranem-a-hrotem-din-914-a2?variantDetail=${hexSocketId}&a=1&b=%2F#product-variants`,
      ],
      ["/srouby-s-metrickym-zavitem/", "/cs/kategorie/srouby-s-metrickym-zavitem"],
      // Ends like a file name; the category opens without a listed product too.
      ["/material-1.4404", "/cs/kategorie/material-1.4404"],
      // Chosen by hand: the old category is closed.
      ["/an-9809", "/cs/kategorie/an-9809-category-3689"],
      ["/nerezove-srouby", "/cs/blog/nerezove-srouby"],
      ["/zasady-ochrany-osobnich-udaju", "/cs/gdpr"],
      // Kept its name.
      ["/kontakty?a=1", "/cs/kontakty?a=1"],
    ])("moves the old shop's address %s in one 301", async (path, target) => {
      const response = await run(path);
      expect(response.status).toBe(301);
      expect(response.headers.get("location")).toBe(`${origin}${target}`);
      expect(await relayedCalls(network.requests)).toHaveLength(0);
    });

    it("answers 410 for an old address nothing replaced", async () => {
      const response = await run("/paletovy-ram");
      expect(response.status).toBe(410);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.text()).toContain("Stránka už neexistuje");
    });

    it("serves the Czech pages without asking which markets there are", async () => {
      expect(rewrite(await run("/cs"))).toBe(`${origin}/`);
      const page = await run("/cs/kosik/shrnuti");
      expect(rewrite(page)).toBe(`${origin}/kosik/shrnuti`);
      expect(forwarded(page, "x-akros-market-locale")).toBe("cs");
      expect(await relayedCalls(network.requests)).toHaveLength(0);
    });

    it.each([
      ["/sk", "/cs"],
      ["/en/", "/cs"],
      ["/en/cart/summary?x=1", "/cs/kosik/shrnuti?x=1"],
      ["/en/kosik", "/cs/kosik"],
      ["/sk/vyhladavanie?q=vrut", "/cs/vyhledavani?q=vrut"],
      ["/sk/moj-ucet/reklamacie", "/cs/muj-ucet/reklamace"],
      // Never a market of AKROS: a page name like any other address without a locale.
      ["/pl", "/cs/pl"],
    ])("moves the old address %s to its Czech page in one redirect", async (path, target) => {
      const response = await run(path);
      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe(`${origin}${target}`);
      expect(await relayedCalls(network.requests)).toHaveLength(0);
    });

    it.each([
      ["/cs/produkt/vrut?variant=3%2C5&x=a%20b", "/cs/produkt/vrut?variant=3%2C5&x=a%20b"],
      ["/", "/cs"],
      ["/produkt/vrut?variant=m6", "/cs/produkt/vrut?variant=m6"],
      ["/nyty-trhaci-iso-15983-a2?x=1", "/cs/produkt/nyty-trhaci-iso-15983-a2?x=1"],
      ["/en/cart/summary?x=1", "/cs/kosik/shrnuti?x=1"],
      ["/cs/foo/?x=1", "/cs/foo?x=1"],
      ["/kosik/?x=1", "/cs/kosik?x=1"],
      ["/en/cart/summary/?x=1", "/cs/kosik/shrnuti?x=1"],
      // The old shop's addresses, with the fragment of a variant.
      [
        "/sroub-m16-x-40-imbus-hr-din-914-a2?a=1",
        `/cs/produkt/srouby-staveci-s-vnitrnim-sestihranem-a-hrotem-din-914-a2?variantDetail=${hexSocketId}&a=1#product-variants`,
      ],
      [
        "/sroub-m16-x-40-imbus-hr-din-914-a2/?a=1",
        `/cs/produkt/srouby-staveci-s-vnitrnim-sestihranem-a-hrotem-din-914-a2?variantDetail=${hexSocketId}&a=1#product-variants`,
      ],
      ["/robots.txt", "/robots.txt"],
      ["/api/feeds/cz/heureka?x=1", "/api/feeds/cz/heureka?x=1"],
    ])("moves www %s to its final address on the apex in one 301", async (path, target) => {
      const response = await run(`https://www.akros.cz${path}`);
      expect(response.status).toBe(301);
      expect(response.headers.get("location")).toBe(`https://akros.cz${target}`);
      expect(rewrite(response)).toBeNull();
    });

    it.each([
      "https://www.akros.cz/paletovy-ram",
      "https://www.akros.cz/paletovy-ram/",
      "https://akros.cz/paletovy-ram/",
      "https://b2b.akros.cz/paletovy-ram",
      "https://b2b.akros.cz/paletovy-ram/",
    ])("answers 410 at once on %s, an old address nothing replaced", async (address) => {
      const response = await run(address);
      expect(response.status).toBe(410);
      expect(response.headers.get("location")).toBeNull();
    });

    it.each([
      [
        "/sroub-m16-x-40-imbus-hr-din-914-a2?a=1",
        `/produkt/srouby-staveci-s-vnitrnim-sestihranem-a-hrotem-din-914-a2?variantDetail=${hexSocketId}&a=1#product-variants`,
      ],
      ["/srouby-s-metrickym-zavitem/", "/kategorie/srouby-s-metrickym-zavitem"],
      ["/", "/"],
      ["/neznama-adresa?x=1", "/"],
      // The old registration page: nobody returns to a sign-in page.
      ["/registrace-noveho-uzivatele-1", "/"],
      ["//evil.com/x", "/"],
      ["/srouby-s-metrickym-zavitem?password=secret", "/kategorie/srouby-s-metrickym-zavitem"],
    ])("moves b2b.akros.cz%s to the login form in one 301", async (path, returnTo) => {
      // Even while the host is still configured as the separate B2B shop.
      rstest.stubEnv("AKROS_B2B_HOSTS", "b2b.akros.cz");
      const response = await run(`https://b2b.akros.cz${path}`);
      expect(response.status).toBe(301);
      const login = new URL(response.headers.get("location") ?? "");
      expect(login.origin + login.pathname).toBe("https://akros.cz/cs/prihlaseni");
      expect([...login.searchParams]).toEqual([["returnTo", returnTo]]);
      // The login form itself answers: no further redirect.
      const form = await run(login.href);
      expect(form.status).toBe(200);
      expect(rewrite(form)).toBe(`https://akros.cz/prihlaseni${login.search}`);
    });

    it("keeps the page's query for the sign-in that returns to it", async () => {
      const page = await run("/cs/detail-objednavky?order=o-1", { "x-akros-store-search": "?x" });
      expect(forwarded(page, "x-akros-store-path")).toBe("/detail-objednavky");
      expect(forwarded(page, "x-akros-store-search")).toBe("?order=o-1");
    });

    it.each([
      ["https://akros.cz", "/cs/kosik/?x=1", "/cs/kosik?x=1"],
      ["https://akros.cz", "/kosik/?x=1", "/cs/kosik?x=1"],
      ["https://ontos-stage-akros.web-revolution.cz", "/cs/", "/cs"],
      ["https://ontos-stage-akros.web-revolution.cz", "/api/ontos/cart/", "/api/ontos/cart"],
    ])("removes the trailing slash of %s%s in one 308", async (host, path, target) => {
      const response = await run(`${host}${path}`);
      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe(`${host}${target}`);
      expect(rewrite(response)).toBeNull();
    });

    it("removes the trailing slash of a B2B address before its gate", async () => {
      rstest.stubEnv("AKROS_B2B_HOSTS", "b2b.shop.test");
      const response = await run("https://b2b.shop.test/cs/kosik/?x=1");
      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe("https://b2b.shop.test/cs/kosik?x=1");
    });

    it.each(["//evil.com/x", "//evil.com/", String.raw`/\evil.com`, "/cs//evil.com"])(
      "never moves www %s off the shop",
      async (path) => {
        const response = await run(`https://www.akros.cz${path}`);
        expect(new URL(response.headers.get("location") ?? "").origin).toBe("https://akros.cz");
      },
    );

    it("does not carry a credential from www to the apex", async () => {
      const response = await run("https://www.akros.cz/cs/prihlaseni?password=secret");
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("https://akros.cz/cs/prihlaseni");
      expect(response.headers.get("cache-control")).toBe("no-store");
    });

    it.each(["https://akros.cz", "https://ontos-stage-akros.web-revolution.cz"])(
      "leaves %s on its own host",
      async (host) => {
        const page = await run(`${host}/cs/kosik?x=1`);
        expect(page.status).toBe(200);
        expect(rewrite(page)).toBe(`${host}/kosik?x=1`);
        const moved = await run(`${host}/kosik?x=1`);
        expect(moved.status).toBe(308);
        expect(moved.headers.get("location")).toBe(`${host}/cs/kosik?x=1`);
      },
    );

    it("moves an old product address to its Czech slug, and a product no longer sold to the homepage", async () => {
      const probes: (string | null)[] = [];
      const catalogDouble = await serveHttp((request) => {
        const path = new URL(request.url).searchParams.get("path");
        probes.push(request.headers.get("x-akros-market-locale"));
        return path === "/produkt/hexagon-nuts"
          ? Response.json({ slug: "matice-sestihranne" })
          : new Response(null, { status: 404 });
      });
      try {
        rstest.stubEnv("PORT", new URL(catalogDouble.origin).port);
        const moved = await run("/en/product/hexagon-nuts?variant=m6");
        expect(moved.status).toBe(308);
        expect(moved.headers.get("location")).toBe(
          `${origin}/cs/produkt/matice-sestihranne?variant=m6`,
        );
        const gone = await run("/sk/produkt/zrusene?variant=m6");
        expect(gone.status).toBe(308);
        expect(gone.headers.get("location")).toBe(`${origin}/cs`);
        expect(probes).toEqual(["cs", "cs"]);
      } finally {
        await catalogDouble.close();
      }
    });

    it.each(["/en//evil.com", String.raw`/sk/\evil.com`, "/en/%2F%2Fevil.com", "/sk/%5Cevil.com"])(
      "never redirects %s off the shop",
      async (path) => {
        const response = await run(`${origin}${path}`);
        const target = new URL(response.headers.get("location") ?? `${origin}/cs`);
        expect(target.origin).toBe(origin);
        expect(target.pathname).toMatch(/^\/cs(?:\/[^/\\]|$)/u);
        expect(decodeURIComponent(target.pathname)).not.toMatch(/\/\/|\\/u);
      },
    );
  });

  it("does not start owner work for an already abandoned navigation", async () => {
    const caller = new AbortController();
    caller.abort();
    const context = nextRequest(`${origin}/cs`, { signal: caller.signal });
    try {
      await context.run(() => proxy(context.request));
      await network.idle();
      expect(await relayedCalls(network.requests)).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
  it.each([
    ["/", "/cs"],
    ["/kategorie/srouby", "/cs/kategorie/srouby"],
    ["/produkt/vrut?variant=3%2C5", "/cs/produkt/vrut?variant=3%2C5"],
    ["/faq", "/cs/faq"],
    ["/srouby", "/cs/srouby"],
    ["/kosik/shrnuti", "/cs/kosik/shrnuti"],
  ])("redirects the legacy URL %s permanently into the Czech market", async (path, target) => {
    const response = await run(path);
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(`${origin}${target}`);
    expect(await relayedCalls(network.requests)).toHaveLength(0);
  });

  it.each([
    "/api/ontos/cart",
    "/_next/static/chunks/main.js",
    "/obrazky/product-123/0192f3a0-0000-7000-8000-000000000001",
    "/novinky-z-erp/obrazky/0192f3a0-0000-7000-8000-000000000002/0192f3a0-0000-7000-8000-000000000001",
    "/robots.txt",
    "/icon.svg",
    "/akros/logo-akros.png",
    "/commerce-customer-context-api/api/portal-auth/verify-email?token=one-use",
  ])("passes %s through without a market", async (path) => {
    const response = await run(path);
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(rewrite(response)).toBeNull();
    expect(await relayedCalls(network.requests)).toHaveLength(0);
  });

  it.each([
    ["/sk/kategoria/srouby?page=2", "sk", "/kategorie/srouby?page=2", "/kategorie/srouby"],
    ["/cs", "cs", "/", "/"],
    ["/en/product/vrut?variant=x", "en", "/produkt/vrut?variant=x", "/produkt/vrut"],
    ["/en/cart/summary", "en", "/kosik/shrnuti", "/kosik/shrnuti"],
    ["/sk/kosik/dodacie-udaje", "sk", "/kosik/dodaci-udaje", "/kosik/dodaci-udaje"],
    ["/cs/faq", "cs", "/faq", "/faq"],
  ])(
    "rewrites %s to the existing route with its market locale",
    async (path, locale, target, store) => {
      const response = await run(path);
      expect(await relayedCalls(network.requests)).toHaveLength(1);
      expect(response.status).toBe(200);
      expect(rewrite(response)).toBe(`${origin}${target}`);
      expect(forwarded(response, "x-akros-market-locale")).toBe(locale);
      expect(forwarded(response, "x-akros-store-path")).toBe(store);
    },
  );

  it.each([
    ["/en/produkt/vrut?variant=3%2C5", "/en/product/vrut?variant=3%2C5"],
    ["/en/kosik/shrnuti", "/en/cart/summary"],
    ["/en/cart/shrnuti?x=1", "/en/cart/summary?x=1"],
    [
      "/sk/kosik/dodaci-udaje?step=2&x=%2F%2Fevil.test",
      "/sk/kosik/dodacie-udaje?step=2&x=%2F%2Fevil.test",
    ],
    ["/sk/vyhledavani?q=vrut", "/sk/vyhladavanie?q=vrut"],
    ["/en/potvrzeni-objednavky?order=o-1", "/en/order-confirmation?order=o-1"],
  ])("moves the Czech page words %s permanently to the market's own", async (path, target) => {
    const response = await run(path);
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(`${origin}${target}`);
  });

  it.each([
    "/en//evil.com",
    "/en//evil.com/",
    String.raw`/en/\evil.com`,
    "/en/%2F%2Fevil.com",
    "/en/%5Cevil.com",
    "//evil.com",
    String.raw`/\evil.com`,
    "/%2F%2Fevil.com",
  ])("never redirects %s off the market's own paths", async (path) => {
    // The full URL: `//evil.com` alone would be read as another host by the test's own URL parsing.
    const response = await run(`${origin}${path}`);
    // Either no redirect at all, or only to a same-origin market path: one slash, then the locale.
    const target = new URL(response.headers.get("location") ?? `${origin}/cs`);
    expect(target.origin).toBe(origin);
    expect(target.pathname).toMatch(/^\/(?:cs|sk|en)(?:\/[^/\\]|$)/u);
    expect(decodeURIComponent(target.pathname)).not.toMatch(/\/\/|\\/u);
  });

  it("moves a Czech product path and slug under /en to the English words and slug in one redirect", async () => {
    const probes: { locale: string | null; path: string | null }[] = [];
    const catalogDouble = await serveHttp((request) => {
      const url = new URL(request.url);
      probes.push({
        locale: request.headers.get("x-akros-market-locale"),
        path: url.searchParams.get("path"),
      });
      return Response.json({ slug: "hexagon-nuts-din-934-a2" });
    });
    try {
      rstest.stubEnv("PORT", new URL(catalogDouble.origin).port);
      const response = await run("/en/produkt/matice-sestihranne-din-934-a2?variant=m6");
      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe(
        `${origin}/en/product/hexagon-nuts-din-934-a2?variant=m6`,
      );
      expect(probes).toEqual([{ locale: "en", path: "/produkt/matice-sestihranne-din-934-a2" }]);
      // At its own words and slug the page renders.
      const shown = await run("/en/product/hexagon-nuts-din-934-a2?variant=m6");
      expect(shown.status).toBe(200);
      expect(rewrite(shown)).toBe(`${origin}/produkt/hexagon-nuts-din-934-a2?variant=m6`);
    } finally {
      await catalogDouble.close();
    }
  });

  it("overwrites a browser-sent market header with the path locale", async () => {
    const response = await run("/sk/kosik", { "x-akros-market-locale": "cs" });
    expect(rewrite(response)).toBe(`${origin}/kosik`);
    expect(await relayedCalls(network.requests)).toHaveLength(1);
    expect(forwarded(response, "x-akros-market-locale")).toBe("sk");
  });

  it.each(["localhost:3070", "127.0.0.1:3070"])(
    "keeps internal rewrites on the receiving origin when the browser uses %s",
    async (host) => {
      const context = nextRequest("http://127.0.0.1:3070/cs", { headers: { host } });
      try {
        const response = await context.run(() => proxy(context.request));
        expect(rewrite(response)).toBe("http://127.0.0.1:3070/");
        expect(response.headers.get("location")).toBeNull();
        expect(forwarded(response, "x-akros-market-locale")).toBe("cs");
        expect(await relayedCalls(network.requests)).toHaveLength(1);
      } finally {
        await context.close();
      }
    },
  );

  it("sends an unknown locale to the root 404 and an inactive market to its unavailable page", async () => {
    const unknown = await run("/de/kategorie/srouby");
    expect(rewrite(unknown)).toBe(`${origin}/_unknown-market`);
    expect(forwarded(unknown, "x-akros-market-locale")).toBe("de");
    const inactive = await run("/pl");
    expect(rewrite(inactive)).toBe(`${origin}/trh-nedostupny`);
    expect(forwarded(inactive, "x-akros-market-locale")).toBe("pl");
    // The market directory is shared across requests.
    expect(await relayedCalls(network.requests)).toHaveLength(1);
  });

  it("leaves an OntOS outage to the page render instead of reporting an unknown market", async () => {
    ownerUnavailable = true;
    const response = await run("/sk/kosik");
    expect(rewrite(response)).toBe(`${origin}/kosik`);
    // An owner outage is the edge's PRODUCT_DATA_UNAVAILABLE, whose declared recovery is a fresh read: three attempts.
    expect(await relayedCalls(network.requests)).toHaveLength(3);
    expect(forwarded(response, "x-akros-market-locale")).toBe("sk");
  });
});
