import { Schema } from "effect";
import { once } from "node:events";
import { stdout } from "node:process";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { GET } from "@/app/api/ontos/product-variants/[slug]/route";
import type { readProducts } from "@/ontos/catalog-server";
import type { CatalogProduct } from "@/ontos/catalog-types";
import { fixtureProducts } from "../support/catalog-fixture";
import { nextRequest } from "../support/next-request";

const withVariants = fixtureProducts.find((product) => product.detail.variants.length > 1);
const noVariants = fixtureProducts.find((product) => product.detail.variants.length === 0);
if (withVariants === undefined || noVariants === undefined) {
  throw new Error("Variant route requires both standalone and variant-group fixtures");
}
const plain: CatalogProduct = { ...noVariants, netWeight: 0.25 };
const page = (products: CatalogProduct[]) => ({
  homepageFeaturedProductIds: [],
  page: 1,
  pageSize: 1,
  products,
  revision: 1,
  total: products.length,
});
const decodeVariantIds = Schema.decodeUnknownSync(
  Schema.Struct({
    product: Schema.Struct({ hasVariants: Schema.Boolean, id: Schema.String }),
    variants: Schema.Array(Schema.Struct({ id: Schema.String })),
  }),
);
const decodeVariants = Schema.decodeUnknownSync(
  Schema.Struct({ variants: Schema.Array(Schema.Unknown) }),
);
/** The route as Next calls it: inside the request whose headers it reads. */
const get = async (request: Request, context: Parameters<typeof GET>[1]) => {
  const next = nextRequest(request.url);
  try {
    return await next.run(() => GET(request, context));
  } finally {
    await next.close();
  }
};
const call = (slug: string, read: typeof readProducts) =>
  get(new Request(`https://shop.test/api/ontos/product-variants/${slug}`), {
    params: Promise.resolve({ slug }),
    read,
  });

let written: string[];
beforeEach(() => {
  rstest.stubEnv("AKROS_TIMING_UNTIL_MS", String(Date.now() + 60_000));
  written = [];
  rstest.spyOn(stdout, "write").mockImplementation((line) => {
    written.push(String(line));
    return true;
  });
});
afterEach(() => {
  rstest.unstubAllEnvs();
  rstest.restoreAllMocks();
});
const ms = expect.any(Number);
/** The one timing record of a call, and proof that it repeats nothing of the request or the product. */
const timing = (...secrets: readonly string[]) => {
  const lines = written.filter((line) => line.includes('"storefront.ingress.route"'));
  expect(lines).toHaveLength(1);
  const [line = ""] = lines;
  for (const secret of secrets) {
    expect(line).not.toContain(secret);
  }
  const record: unknown = JSON.parse(line);
  return record;
};

describe("GET /api/ontos/product-variants/[slug]", () => {
  it("times every phase of an answer without naming the product", async () => {
    await call(withVariants.slug, async () => page([withVariants]));
    expect(timing(withVariants.slug, withVariants.id, withVariants.name)).toEqual({
      abortedMs: null,
      event: "storefront.ingress.route",
      phases: { admission: ms, encoding: ms, price: ms, projection: ms, read: ms },
      route: "product-variants",
      startedAt: ms,
      status: 200,
      stoppedIn: null,
      totalMs: ms,
      traceId: null,
    });
  });

  it("names the phase that failed, never the failure's text", async () => {
    rstest.spyOn(console, "error").mockImplementation(() => {});
    await call("private-slug", async () => {
      throw new Error("private failure");
    });
    expect(timing("private")).toMatchObject({
      phases: { admission: ms, read: ms },
      status: 503,
      stoppedIn: "read",
    });
  });

  it("reads the product's full OntOS record and returns its card and variants", async () => {
    const requests: unknown[] = [];
    const response = await call(withVariants.slug, async (query, fields, fresh, options) => {
      requests.push([query, fields, fresh, options?.operation !== undefined]);
      return page([withVariants]);
    });
    expect(requests).toEqual([[{ pageSize: 1, slug: withVariants.slug }, "full", false, true]]);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = decodeVariantIds(await response.json());
    expect(body.product).toMatchObject({ hasVariants: true, id: withVariants.id });
    expect(body.variants.map((variant) => variant.id)).toEqual(
      withVariants.detail.variants.map((variant) => variant.id),
    );
  });

  it("presents a product without variants as its own single concrete item", async () => {
    const response = await call(plain.slug, async () => page([plain]));
    const body = decodeVariants(await response.json());
    expect(body.variants).toEqual([
      expect.objectContaining({
        id: plain.id,
        priceMinor: plain.priceMinor,
        sku: plain.sku,
        sourceNetWeight: 0.25,
      }),
    ]);
  });

  it("answers 404 for an unknown product and 503 when OntOS fails", async () => {
    const missing = await call("missing", async () => page([]));
    const failed = await call("missing", async () => {
      throw new Error("down");
    });
    expect(missing.status).toBe(404);
    expect(failed.status).toBe(503);
  });

  it("never offers public prices when the customer's own could not be read", async () => {
    const asked: unknown[] = [];
    const response = await get(
      new Request(`https://shop.test/api/ontos/product-variants/${withVariants.slug}`),
      {
        params: Promise.resolve({ slug: withVariants.slug }),
        price: async (_page, _operation, charged) => {
          asked.push(charged);
          throw new Error("Customer group prices unavailable");
        },
        read: async (_query, _fields, _fresh, options) => {
          asked.push(options?.shared);
          return page([withVariants]);
        },
      },
    );
    // The shared read asks for no prices itself: one price question, and its failure is an outage.
    expect(asked).toEqual([true, true]);
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("variants");
  });

  it.each([true, undefined])(
    "says beside the public prices whether the session was refused (%s)",
    async (sessionRefused) => {
      const response = await get(
        new Request(`https://shop.test/api/ontos/product-variants/${withVariants.slug}`),
        {
          params: Promise.resolve({ slug: withVariants.slug }),
          price: async (shared) =>
            await Promise.resolve(sessionRefused === true ? { ...shared, sessionRefused } : shared),
          read: async () => page([withVariants]),
        },
      );
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(body).toHaveProperty("variants");
      if (sessionRefused === true) {
        expect(body).toHaveProperty("sessionRefused", true);
      } else {
        expect(body).not.toHaveProperty("sessionRefused");
      }
    },
  );

  it("cancels the product read when the caller disconnects", async () => {
    const caller = new AbortController();
    const started = Promise.withResolvers<boolean>();
    const response = get(
      new Request(`https://shop.test/api/ontos/product-variants/${plain.slug}`, {
        signal: caller.signal,
      }),
      {
        params: Promise.resolve({ slug: plain.slug }),
        read: async (_query, _fields, _fresh, options) => {
          const operation = options?.operation;
          started.resolve(operation !== undefined);
          if (operation === undefined) {
            throw new Error("Route did not own a product-read operation");
          }
          await once(operation.signal, "abort");
          operation.check();
          return page([plain]);
        },
      },
    );
    expect(await started.promise).toBe(true);
    caller.abort();
    const cancelled = await response;
    expect(cancelled.status).toBe(499);
    expect(await cancelled.json()).toMatchObject({ code: "cancelled" });
    expect(timing(plain.slug)).toMatchObject({ abortedMs: ms, status: 499, stoppedIn: "read" });
  });
});
