import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { Layer, ManagedRuntime, Schema } from "effect";
import { createOperation, INGRESS_BYTES } from "@ontos/storefront-runtime";
import { jsonBody, jsonValue } from "@/ontos/http";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { POST } from "@/app/api/ontos/search/route";
import { clearSharedReads } from "@/ontos/shared-read";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, relayedCalls, stubStorefrontClient } from "../support/owner-relay";

const searchPath = "/api/ontos/search";
const gatewayRead = Schema.Struct({ audience: Schema.String, query: Schema.Unknown });
const catalogQuery = Schema.Struct({
  view: Schema.Struct({
    storefront: Schema.Boolean,
    storefrontCatalog: Schema.Record(Schema.String, Schema.Unknown),
  }),
});
let network: Awaited<ReturnType<typeof serveHttp>>;

const ask = (body: string, locale = "cs") =>
  fetch(`${network.origin}${searchPath}`, {
    body,
    headers: { "content-type": "application/json", "x-akros-market-locale": locale },
    method: "POST",
  });

const ownerRequests = async () => await relayedCalls(network.requests);

/** Merchandise and the Market catalog, as the edge relays them. */
const owners = ownerDouble((owner) => {
  const read = Schema.decodeUnknownSync(gatewayRead)({ audience: owner.owner, query: owner.query });
  if (read.audience !== "commerce-market-catalog" && read.audience !== "merchandise") {
    return new Response("Unknown owner", { status: 404 });
  }
  return Response.json(
    read.audience === "commerce-market-catalog"
      ? activeMarketCatalog
      : { categories: [], market: catalogMarket, page: 1, pageSize: 6, products: [], total: 0 },
  );
});

const productQueries = async () => {
  const readsSource = await ownerRequests();
  const reads = readsSource.map((owner) =>
    Schema.decodeUnknownSync(gatewayRead)({ audience: owner.owner, query: owner.query }),
  );
  return reads
    .filter((read) => read.audience === "merchandise")
    .map((read) => Schema.decodeUnknownSync(catalogQuery)(read.query).view.storefrontCatalog)
    .filter((query) => query.mode !== "categories");
};

beforeEach(async () => {
  // Search answers are shared process-wide for 15 s (c974b2fe8f): each test starts as a fresh process.
  clearSharedReads();
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/search-suggestions")) {
      return Response.json({ groups: [{ group: "CONTENT", items: [] }], state: "suggestions" });
    }
    if (path === searchPath) {
      const context = nextRequest(request.url, {
        headers: request.headers,
        method: request.method,
      });
      try {
        return await context.run(() => POST(request));
      } finally {
        await context.close();
      }
    }
    return await owners(request);
  });
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
});

afterEach(async () => {
  try {
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

const empty = { categories: [], items: [], total: 0 };

describe("public storefront search query ingress", () => {
  it.each(['{"q":', '["unfinished"', ""])(
    "rejects invalid JSON instead of interpreting it as an empty query: %j",
    async (body) => {
      const response = await fetch(`${network.origin}${searchPath}`, {
        body,
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      expect(response.status).toBe(400);
      expect(await response.json()).not.toHaveProperty("items");
      await network.idle();
      expect(await ownerRequests()).toEqual([]);
    },
  );
  it.each([
    JSON.stringify({ q: "x".repeat(INGRESS_BYTES) }),
    JSON.stringify("ž".repeat(INGRESS_BYTES / 2)),
  ])("bounds the actual ingress bytes before query normalization (%#)", async (body) => {
    const request = new Request(`http://shop.test${searchPath}`, {
      body,
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(request.headers.get("content-length")).toBeNull();
    const response = await POST(request);
    expect(response.status).toBe(413);
    expect(await response.json()).not.toHaveProperty("items");
    expect(await ownerRequests()).toEqual([]);
  });
  it("does not turn browser cancellation into a successful empty result", async () => {
    const caller = new AbortController();
    caller.abort();
    const response = await POST(
      new Request(`http://shop.test${searchPath}`, {
        body: JSON.stringify("short"),
        headers: { "content-type": "application/json" },
        method: "POST",
        signal: caller.signal,
      }),
    );
    expect(response.status).toBe(499);
    expect(await response.json()).toMatchObject({ code: "cancelled" });
    expect(await ownerRequests()).toEqual([]);
  });
  it("preserves the operation deadline at the permissive JSON boundary", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    try {
      const operation = await runtime.runPromise(createOperation({ timeoutMs: 0 }));
      try {
        await expect(
          jsonValue(
            new Request(`http://shop.test${searchPath}`, {
              body: JSON.stringify(null),
              headers: { "content-type": "application/json" },
              method: "POST",
            }),
            undefined,
            operation,
          ),
        ).rejects.toMatchObject({ kind: "deadline" });
      } finally {
        operation.dispose();
      }
    } finally {
      await runtime.dispose();
    }
    expect(await ownerRequests()).toEqual([]);
  });
  it.each([[], "scalar", null].map((body) => [body]))(
    "keeps object-shaped endpoint validation strict for %j",
    async (body) => {
      await expect(
        jsonBody(
          new Request("http://shop.test/object-endpoint", {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
        ),
      ).rejects.toMatchObject({ status: 400 });
    },
  );

  it.each(["šš", "Český šroub", "x".repeat(200)])(
    "forwards a valid query trimmed and never accent-stripped: %s",
    async (query) => {
      const response = await ask(JSON.stringify({ q: `  ${query}  ` }));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual(empty);
      await network.idle();
      // One real card read, with no full-variant hydration for the empty result.
      expect(await productQueries()).toEqual([
        {
          fields: "card",
          includeCategories: false,
          marketId: catalogMarket.marketId,
          page: 1,
          pageSize: 6,
          q: query,
          storefrontAppId: "akros-storefront",
        },
      ]);
    },
  );

  it("cuts text longer than 200 characters to 200 instead of rejecting it", async () => {
    const response = await ask(JSON.stringify({ q: `  ${"x".repeat(200)}yyy  ` }));
    expect(response.status).toBe(200);
    await response.json();
    await network.idle();
    expect(await productQueries()).toEqual([
      {
        fields: "card",
        includeCategories: false,
        marketId: catalogMarket.marketId,
        page: 1,
        pageSize: 6,
        q: "x".repeat(200),
        storefrontAppId: "akros-storefront",
      },
    ]);
  });

  it.each(
    [
      {},
      { q: null },
      { q: 1 },
      { q: [] },
      { q: {} },
      { q: "" },
      { q: " \t\n " },
      { q: "š" },
      { q: " a " },
      [],
      "šroub",
      "",
      1,
      null,
      true,
      false,
    ].map((body) => [body]),
  )("answers %j with no results and no owner read, never a 400", async (body) => {
    const response = await ask(JSON.stringify(body));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(empty);
    await network.idle();
    expect(
      network.requests.filter((request) => new URL(request.url).pathname === searchPath),
    ).toHaveLength(1);
    expect(await ownerRequests()).toEqual([]);
  });
});
