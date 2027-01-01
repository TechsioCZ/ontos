import { expect, it, rstest } from "@rstest/core";
import { GET } from "@/app/api/ontos/ready/route";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { landing } from "../support/landing";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { suggestionRow } from "../support/suggestion-fixture";

// Alone in its file, as every test that starts a shop (see `startShop`): the warm-up of another shop in this process
// would go on, and its product feeds would read variant records here too.
it("opens the shop before it reads the landing's variant records, which its own visit alone asks for", async () => {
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
