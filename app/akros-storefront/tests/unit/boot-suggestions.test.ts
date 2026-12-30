import { expect, it, rstest } from "@rstest/core";
import { register } from "@/instrumentation";
import { landingAnswered } from "@/ontos/readiness";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { suggestionRow } from "../support/suggestion-fixture";

it("is ready only once the suggestions are filled, and recovers from an owner outage at boot", async () => {
  let outage = true;
  let refused = 0;
  const owners = ownerDouble((owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(activeMarketCatalog);
    }
    if (outage) {
      refused += 1;
      return Response.json({ code: "unavailable" }, { status: 500 });
    }
    return Response.json({
      categories: [],
      market: catalogMarket,
      products: [],
      revision: 1,
      suggestions: [suggestionRow({ id: "vrut", name: "Vrut", sku: "V" })],
      total: 1,
    });
  });
  // One server plays OntOS and the shop's own address, where the warm-up visits its pages.
  const network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/search") {
      return Response.json({ items: [], total: 0 }, { status: outage ? 503 : 200 });
    }
    return pathname.startsWith("/cs") ? new Response("<html></html>") : await owners(request);
  });
  rstest.stubEnv("NEXT_RUNTIME", "nodejs");
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("PORT", new URL(network.origin).port);
  stubStorefrontClient();
  try {
    await register();
    await rstest.waitFor(() => expect(refused).toBeGreaterThan(0), { timeout: 6000 });
    expect(landingAnswered()).toBe(false);
    outage = false;
    await rstest.waitFor(() => expect(landingAnswered()).toBe(true), { timeout: 15_000 });
  } finally {
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
}, 30_000);
