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
const catalogQuery = Schema.Struct({
  view: Schema.Struct({
    storefront: Schema.Boolean,
    storefrontCatalog: Schema.Record(Schema.String, Schema.Unknown),
  }),
});
let network: Awaited<ReturnType<typeof serveHttp>>;

const ask = (body: string) =>
  fetch(`${network.origin}${searchPath}`, {
    body,
    headers: { "content-type": "application/json", "x-akros-market-locale": "cs" },
    method: "POST",
  });

const ownerRequests = async () => await relayedCalls(network.requests);

/** Merchandise and the Market catalog, as the edge relays them. */
const owners = ownerDouble((owner) => {
  if (owner.owner !== "commerce-market-catalog" && owner.owner !== "merchandise") {
    return new Response("Unknown owner", { status: 404 });
  }
  return Response.json(
    owner.owner === "commerce-market-catalog"
      ? activeMarketCatalog
      : { categories: [], market: catalogMarket, page: 1, pageSize: 6, products: [], total: 0 },
  );
});

const productQueries = async () => {
  const requests = await ownerRequests();
  return requests
    .filter(({ owner }) => owner === "merchandise")
    .map(({ query }) => Schema.decodeUnknownSync(catalogQuery)(query).view.storefrontCatalog)
    .filter((query) => query.mode !== "categories");
};

beforeEach(async () => {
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

  const limit = "x".repeat(200);
  it.each([
    ["šš", "šš"],
    ["Český šroub", "Český šroub"],
    [limit, limit],
    [`${limit}yyy`, limit],
  ] as const)(
    "trims and caps the query at 200 characters without stripping accents: %s",
    async (input, query) => {
      const response = await ask(JSON.stringify({ q: `  ${input}  ` }));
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
