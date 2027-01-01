import { expect, it, rstest } from "@rstest/core";
import { parseCsv } from "@/features/cart/cart-file";
import { getVariantRangeFilters } from "@app/merchandise-storefront-contracts/variant-ranges";
import { resolveCartImport } from "@/ontos/cart-import";
import { Schema } from "effect";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";

const catalogQuery = Schema.decodeUnknownSync(
  Schema.Struct({ view: Schema.Struct({ storefrontCatalog: Schema.JsonObject }) }),
);

it("resolves 100 CSV rows from one read of the search memory, without a search of the owner", async () => {
  const codes = Array.from({ length: 50 }, (_, index) => `SKU-${index}`);
  const csv = [...codes, ...codes.map((code) => code.toLowerCase())]
    .map((code) => `${code};2`)
    .join("\r\n");
  const { rows } = parseCsv(csv);
  expect(rows).toHaveLength(100);
  const queries: Schema.JsonObject[] = [];
  const network = await serveHttp(
    ownerDouble(async (owner) => {
      if (owner.owner === "commerce-market-catalog") {
        return Response.json(activeMarketCatalog);
      }
      const query = catalogQuery(owner.query).view.storefrontCatalog;
      queries.push(query);
      return Response.json({
        market: catalogMarket,
        products: [],
        revision: 1,
        suggestions: [],
        total: 0,
      });
    }),
  );
  const original = window.location.href;
  browserAt(network.origin);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  const context = nextRequest(network.origin, { headers: { "x-akros-market-locale": "cs" } });
  try {
    const result = await context.run(() => resolveCartImport(rows, {}));
    expect(queries.filter(({ mode }) => mode === "suggestions")).toHaveLength(1);
    expect(queries.filter(({ q }) => q !== undefined)).toEqual([]);
    expect(result.rows).toEqual(
      codes.map((code, index) => ({
        code,
        quantity: 0,
        requested: 4,
        rows: [index + 1, index + 51],
        status: "unknown",
      })),
    );
  } finally {
    await context.close();
    await network.close();
    browserAt(original);
    rstest.unstubAllEnvs();
  }
});

it("extracts both dimensions from 2,000 variant labels in one label pass", () => {
  let reads = 0;
  const variants = Array.from({ length: 2000 }, (_, index) => ({
    id: `variant-${index}`,
    get label() {
      reads += 1;
      return `vrut ${3 + (index % 8)} x ${10 + Math.floor(index / 8)}`;
    },
    parameters: [],
  }));
  const filters = getVariantRangeFilters({ name: "VRUTY DIN 7997" }, variants);
  expect(reads).toBe(variants.length);
  expect(
    filters.map(({ bounds, dimension, values }) => [
      dimension,
      bounds,
      values.size,
      values.get("variant-1999"),
    ]),
  ).toEqual([
    ["diameter", [3, 10], 2000, 10],
    ["length", [10, 259], 2000, 259],
  ]);
});
