// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import { serveHttp } from "../support/http";
import {
  TEST_ACCESS_TOKEN,
  ownerDouble,
  relayedCalls,
  stubStorefrontClient,
} from "../support/owner-relay";
import { nextRequest } from "../support/next-request";

const legalEntityId = "71000000-0000-4000-8000-000000000024";
const marketRef = { resourceId: "71000000-0000-4000-8000-000000000025" };
const effectivePeriod = { startsAt: "2020-01-01T00:00:00.000Z" };
let network: Awaited<ReturnType<typeof serveHttp>>;

beforeAll(async () => {
  network = await serveHttp(
    ownerDouble((owner) => {
      if (owner.method !== "POST" || owner.path !== "/reads/current-market-catalog") {
        return Response.json({ error: "Unexpected request" }, { status: 404 });
      }
      return Response.json({
        associations: [
          {
            channel: "B2C",
            effectivePeriod,
            marketRef,
            sellingLegalEntityRef: { resourceId: legalEntityId },
            storefrontRef: { appId: "akros-storefront" },
          },
        ],
        markets: [
          {
            effectivePeriod,
            lifecycle: "ACTIVE",
            marketCode: "CZ",
            marketRef,
            sellingLegalEntityRef: { resourceId: legalEntityId },
            supportedLocales: ["cs-CZ"],
          },
        ],
      });
    }),
  );
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  vi.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
});

afterAll(async () => {
  try {
    await network.close();
  } finally {
    vi.unstubAllEnvs();
  }
});

const requestProxy = async (url: URL, init?: RequestInit) => {
  const context = nextRequest(url.href, init);
  try {
    return await context.run(() => proxy(context.request));
  } finally {
    await context.close();
  }
};

describe("credential query guard", () => {
  it.each(["password", "newPassword", "Password", "api_key", "client_secret", "access_token"])(
    "strips %s before rendering an auth page",
    async (key) => {
      const url = new URL("https://store.test/sk/prihlaseni");
      url.searchParams.set(key, "query-probe");
      const response = await requestProxy(url);
      expect(response.status).toBe(303);
      // The login page of the same market, in its own words.
      expect(new URL(response.headers.get("location") ?? "").href).toBe(
        "https://store.test/sk/prihlasenie",
      );
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    },
  );
  it("does not redirect a Zerops request to Next's internal listener origin", async () => {
    const url = new URL("https://0.0.0.0:3070/prihlaseni");
    url.searchParams.set("password", "proxy-origin-probe");
    const response = await requestProxy(url, {
      headers: { host: "ontos-stage-akros.web-revolution.cz", "x-forwarded-proto": "https" },
    });
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get("location") ?? "").href).toBe(
      // A legacy URL without a market goes to the Czech market's login.
      "https://ontos-stage-akros.web-revolution.cz/cs/prihlaseni",
    );
  });
  it("preserves legitimate verification tokens and normal navigation", async () => {
    const verificationPath = "/cs/overeni-emailu?token=one-use";
    const navigationPath = "/cs/prihlaseni?returnTo=%2Fkosik";
    const verificationResponse = await requestProxy(
      new URL(verificationPath, "https://store.test"),
    );
    const navigationResponse = await requestProxy(new URL(navigationPath, "https://store.test"));
    for (const { path, response } of [
      { path: verificationPath, response: verificationResponse },
      { path: navigationPath, response: navigationResponse },
    ]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("x-middleware-rewrite")).toBe(
        new URL(path.slice(3), "https://store.test").href,
      );
    }
    await network.idle();
    // Both navigations resolve their market from one directory read the process shares for 60 s (400f19cd47); the
    // read carries the storefront key and its own correlation, never a shopper's credential.
    const reads = await relayedCalls(network.requests);
    expect(reads).toHaveLength(1);
    for (const read of reads) {
      expect(read.authorization).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
      expect(read.cookie).toBeNull();
      expect(read).toMatchObject({
        owner: "commerce-market-catalog",
        query: { at: expect.any(String) },
        readName: "current-market-catalog",
      });
    }
  });
});
