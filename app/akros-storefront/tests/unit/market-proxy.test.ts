// @vitest-environment node
import { aroundEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { proxy as marketProxy } from "@/proxy";
import { serveHttp } from "../support/http";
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
  await Promise.all(
    network.requests.map(async (request) => {
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe("/shell-super-app-api/auth/api-key/gateway-read");
      expect(request.headers.get("x-api-key")).toBe("market-proxy-test-key");
      expect(await request.json()).toEqual({
        audience: "commerce-market-catalog",
        legalEntityId,
        query: { at: expect.any(String) },
        readName: "current-market-catalog",
      });
    }),
  );
};

aroundEach(async (runTest) => {
  // Each proxy invocation has its own owner operation, separate from a later render.
  vi.resetModules();
  ownerUnavailable = false;
  // Match next.config.ts: preserve the real receiving URL in NextRequest.
  vi.stubEnv("__NEXT_NO_MIDDLEWARE_URL_NORMALIZE", "1");
  try {
    network = await serveHttp(() =>
      ownerUnavailable
        ? Response.json({ code: "owner_unavailable" }, { status: 500 })
        : Response.json(catalog, {
            headers: {
              "x-ontos-gateway-context": JSON.stringify({
                apiBaseUrl: "/shell-super-app-api/module-api/commerce-market-catalog",
                compositionRevision: "a".repeat(64),
                expiresAt: Math.floor(Date.now() / 1000) + 300,
                token: "market-proxy-read",
              }),
            },
          }),
    );
    try {
      vi.stubEnv("ONTOS_SHELL_URL", network.origin);
      vi.stubEnv("ONTOS_AKROS_STOREFRONT_API_KEY", "market-proxy-test-key");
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
  it("does not start owner work for an already abandoned navigation", async () => {
    onTestFinished(expectOwnerRequests);
    const caller = new AbortController();
    caller.abort();
    const context = nextRequest(`${origin}/cs`, { signal: caller.signal });
    try {
      await context.run(() => proxy(context.request));
      await network.idle();
      expect(network.requests).toHaveLength(0);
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
    expect(network.requests).toHaveLength(0);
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
    expect(network.requests).toHaveLength(0);
  });

  it.each([
    ["/sk/kategorie/srouby?page=2", "sk", "/kategorie/srouby?page=2", "/kategorie/srouby"],
    ["/cs", "cs", "/", "/"],
    ["/en/produkt/vrut?variant=x", "en", "/produkt/vrut?variant=x", "/produkt/vrut"],
    ["/cs/faq", "cs", "/faq", "/faq"],
  ])(
    "rewrites %s to the existing route with its market locale",
    async (path, locale, target, store) => {
      onTestFinished(expectOwnerRequests);
      const response = await run(path);
      expect(network.requests).toHaveLength(1);
      expect(response.status).toBe(200);
      expect(rewrite(response)).toBe(`${origin}${target}`);
      expect(forwarded(response, "x-akros-market-locale")).toBe(locale);
      expect(forwarded(response, "x-akros-store-path")).toBe(store);
    },
  );

  it("overwrites a browser-sent market header with the path locale", async () => {
    onTestFinished(expectOwnerRequests);
    const response = await run("/sk/kosik", { "x-akros-market-locale": "cs" });
    expect(network.requests).toHaveLength(1);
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
        expect(network.requests).toHaveLength(1);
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
    expect(network.requests).toHaveLength(1);
  });

  it("leaves an OntOS outage to the page render instead of reporting an unknown market", async () => {
    onTestFinished(expectOwnerRequests);
    ownerUnavailable = true;
    const response = await run("/sk/kosik");
    expect(rewrite(response)).toBe(`${origin}/kosik`);
    expect(network.requests).toHaveLength(1);
    expect(forwarded(response, "x-akros-market-locale")).toBe("sk");
  });
});
