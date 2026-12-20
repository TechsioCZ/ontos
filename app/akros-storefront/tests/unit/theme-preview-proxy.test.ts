import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { proxy as storefrontProxy } from "@/proxy";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { THEME_COOKIE, THEME_HEADER } from "@/theme-preview/config";
import { serveHttp } from "../support/http";
import {
  TEST_ACCESS_TOKEN,
  ownerDouble,
  relayedCalls,
  stubStorefrontClient,
} from "../support/owner-relay";
import { nextRequest } from "../support/next-request";

const origin = "https://ontos-akros.web-revolution.cz";
const authCookie = "ontos-auth=unchanged";
const appId = "akros-storefront";
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const marketRef = { resourceId: "72000000-0000-4000-8000-000000000001" };
const sellingLegalEntityRef = { resourceId: legalEntityId };
const effectivePeriod = { startsAt: "2000-01-01T00:00:00.000Z" };
const catalog = {
  associations: [
    {
      channel: "B2C",
      effectivePeriod,
      marketRef,
      sellingLegalEntityRef,
      storefrontRef: { appId, tenantId: "same-tenant" },
    },
  ],
  markets: [
    {
      effectivePeriod,
      lifecycle: "ACTIVE",
      marketCode: "CZ",
      marketRef,
      sellingLegalEntityRef,
      supportedLocales: ["cs"],
    },
  ],
};
let network: Awaited<ReturnType<typeof serveHttp>>;
let proxy: typeof storefrontProxy;

beforeEach(async () => {
  rstest.resetModules();
  rstest.stubEnv("__NEXT_NO_MIDDLEWARE_URL_NORMALIZE", "1");
  network = await serveHttp(ownerDouble(() => Response.json(catalog)));
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", appId);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  rstest.stubEnv("STOREFRONT_THEME_PREVIEW_ENABLED", "true");
  ({ proxy } = await import("@/proxy"));
});

afterEach(async () => {
  try {
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

const run = async (path: string, sessionTheme = "") => {
  const request = nextRequest(new URL(path, origin).href, {
    headers: {
      cookie: sessionTheme === "" ? authCookie : `${authCookie}; ${THEME_COOKIE}=${sessionTheme}`,
      [THEME_HEADER]: "forged",
    },
  });
  try {
    return await request.run(() => proxy(request.request));
  } finally {
    await request.close();
    await network.idle();
  }
};
const forwarded = (response: Response, header: string) =>
  response.headers.get(`x-middleware-request-${header}`);
const targetOf = (response: Response) => {
  const target = response.headers.get("x-middleware-rewrite");
  if (target === null) {
    throw new TypeError("Expected the real proxy to rewrite the document");
  }
  return new URL(target);
};
const expectSameOwner = async () => {
  const reads = await relayedCalls(network.requests);
  expect(reads).toHaveLength(1);
  for (const read of reads) {
    expect(read).toMatchObject({
      authorization: `Bearer ${TEST_ACCESS_TOKEN}`,
      method: "POST",
      owner: "commerce-market-catalog",
      query: { at: expect.any(String) },
      readName: "current-market-catalog",
    });
  }
};

describe("DEV theme routing on the real request and owner interfaces", () => {
  it.each(["akros", "business", "n1"])(
    "forwards %s while retaining the exact owner, seller, market and auth cookie",
    async (theme) => {
      const response = await run(`/cs/vyhledavani?q=bolt&theme=${theme}&page=2`);
      expect(forwarded(response, THEME_HEADER)).toBe(theme);
      expect(forwarded(response, "cookie")).toBe(authCookie);
      expect(forwarded(response, MARKET_LOCALE_HEADER)).toBe("cs");
      const target = targetOf(response);
      expect(target.origin).toBe(origin);
      expect(target.pathname).toBe("/vyhledavani");
      expect(target.search).toBe(`?q=bolt&theme=${theme}&page=2`);
      expect(response.cookies.get(THEME_COOKIE)).toMatchObject({
        httpOnly: true,
        path: "/",
        sameSite: "lax",
        secure: true,
        value: theme,
      });
      expect(response.cookies.get(THEME_COOKIE)?.maxAge).toBeUndefined();
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      await expectSameOwner();
    },
  );

  it("retains the session preference, overwrites forged headers, and does not change owner identity", async () => {
    const response = await run("/cs/vyhledavani?q=bolt", "business");
    expect(forwarded(response, THEME_HEADER)).toBe("business");
    expect(forwarded(response, "cookie")).toBe(`${authCookie}; ${THEME_COOKIE}=business`);
    expect(response.cookies.get(THEME_COOKIE)).toBeUndefined();
    await expectSameOwner();
  });

  it("rejects unknown themes before any owner read", async () => {
    const response = await run("/cs/vyhledavani?theme=unknown");
    expect(response.status).toBe(400);
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    expect(network.requests).toHaveLength(0);
  });

  it("keeps disabled deployments on their original rewrite, owner and cookie boundary", async () => {
    rstest.stubEnv("STOREFRONT_THEME_PREVIEW_ENABLED", "false");
    const response = await run("/cs/vyhledavani?theme=unknown", "n1");
    expect(response.status).toBe(200);
    expect(forwarded(response, THEME_HEADER)).toBeNull();
    expect(response.cookies.get(THEME_COOKIE)).toBeUndefined();
    expect(response.headers.get("cache-control")).toBeNull();
    expect(targetOf(response).pathname).toBe("/vyhledavani");
    await expectSameOwner();
  });

  it("does not route or change cookies on data APIs", async () => {
    const response = await run("/api/ontos/cart?theme=n1");
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.cookies.get(THEME_COOKIE)).toBeUndefined();
    expect(network.requests).toHaveLength(0);
  });
});
