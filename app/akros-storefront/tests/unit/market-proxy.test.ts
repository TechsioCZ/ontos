// @vitest-environment node
import { aroundEach, describe, expect, it, onTestFinished, vi } from "vitest";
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

aroundEach(async (runTest) => {
  // Each proxy invocation has its own owner operation, separate from a later render.
  vi.resetModules();
  ownerUnavailable = false;
  vi.stubEnv("STOREFRONT_BRAND", "sroubshop");
  // Match next.config.ts: preserve the real receiving URL in NextRequest.
  vi.stubEnv("__NEXT_NO_MIDDLEWARE_URL_NORMALIZE", "1");
  try {
    network = await serveHttp(
      ownerDouble(() =>
        ownerUnavailable
          ? Response.json({ code: "owner_unavailable" }, { status: 500 })
          : Response.json(catalog),
      ),
    );
    try {
      vi.stubEnv("ONTOS_SHELL_URL", network.origin);
      stubStorefrontClient();
      vi.stubEnv("ONTOS_STOREFRONT_APP_ID", appId);
      vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
      ({ proxy } = await import("@/proxy"));
      await runTest();
    } finally {
      await network.close();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("market routing proxy", () => {
  it("rejects non-Czech AKROS routes even when the owner lists those markets", async () => {
    vi.stubEnv("STOREFRONT_BRAND", "akros");
    for (const response of await Promise.all([run("/en"), run("/sk"), run("/en/products")])) {
      expect(response.status).toBe(404);
      expect(rewrite(response)).toBe(`${origin}/_unknown-market`);
    }
    expect(rewrite(await run("/cs"))).toBe(`${origin}/`);
  });

  it("does not start owner work for an already abandoned navigation", async () => {
    onTestFinished(expectOwnerRequests);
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
    onTestFinished(expectOwnerRequests);
    const response = await run(path);
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(`${origin}${target}`);
    expect(await relayedCalls(network.requests)).toHaveLength(0);
  });

  it.each([
    "/api/ontos/cart",
    "/_next/static/chunks/main.js",
    "/robots.txt",
    "/icon.svg",
    "/akros/logo-akros.png",
    "/commerce-customer-context-api/api/portal-auth/verify-email?token=one-use",
  ])("passes %s through without a market", async (path) => {
    onTestFinished(expectOwnerRequests);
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
      onTestFinished(expectOwnerRequests);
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
    onTestFinished(expectOwnerRequests);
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
    onTestFinished(expectOwnerRequests);
    // The full URL: `//evil.com` alone would be read as another host by the test's own URL parsing.
    const response = await run(`${origin}${path}`);
    // Either no redirect at all, or only to a same-origin market path: one slash, then the locale.
    const target = new URL(response.headers.get("location") ?? `${origin}/cs`);
    expect(target.origin).toBe(origin);
    expect(target.pathname).toMatch(/^\/(?:cs|sk|en)(?:\/[^/\\]|$)/u);
    expect(decodeURIComponent(target.pathname)).not.toMatch(/\/\/|\\/u);
  });

  it("moves a Czech product path and slug under /en to the English words and slug in one redirect", async () => {
    onTestFinished(expectOwnerRequests);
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
      vi.stubEnv("PORT", new URL(catalogDouble.origin).port);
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
    onTestFinished(expectOwnerRequests);
    const response = await run("/sk/kosik", { "x-akros-market-locale": "cs" });
    expect(rewrite(response)).toBe(`${origin}/kosik`);
    expect(await relayedCalls(network.requests)).toHaveLength(1);
    expect(forwarded(response, "x-akros-market-locale")).toBe("sk");
  });

  it.each(["localhost:3070", "127.0.0.1:3070"])(
    "keeps internal rewrites on the receiving origin when the browser uses %s",
    async (host) => {
      onTestFinished(expectOwnerRequests);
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
    onTestFinished(expectOwnerRequests);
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
    onTestFinished(expectOwnerRequests);
    ownerUnavailable = true;
    const response = await run("/sk/kosik");
    expect(rewrite(response)).toBe(`${origin}/kosik`);
    // An owner outage is the edge's PRODUCT_DATA_UNAVAILABLE, whose declared recovery is a fresh read: three attempts.
    expect(await relayedCalls(network.requests)).toHaveLength(3);
    expect(forwarded(response, "x-akros-market-locale")).toBe("sk");
  });
});
