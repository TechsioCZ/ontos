import { expect, it, rstest } from "@rstest/core";
import { register } from "@/instrumentation";
import { GET } from "@/app/api/ontos/ready/route";
import { searchAnswered } from "@/ontos/readiness";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { suggestionRow } from "../support/suggestion-fixture";

it("a shop started while OntOS is away opens by itself within seconds of its return, also without its texts", async () => {
  let away = true;
  let attempts = 0;
  const failed: string[] = [];
  const owners = ownerDouble((owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(activeMarketCatalog);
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
  const network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (away) {
      // Each attempt ends at its first request.
      attempts += 1;
      return new Response("unavailable", { status: 503 });
    }
    if (pathname === "/cs") {
      return new Response(
        '<html><a href="/cs/produkt/vrut">Vrut</a><span data-catalog-answered="" hidden=""></span></html>',
      );
    }
    if (pathname === "/api/ontos/search") {
      return Response.json({ items: [], total: 0 });
    }
    if (pathname.startsWith("/cs/")) {
      // A product page and every page of text fail: the shop sells without them.
      failed.push(pathname);
      return new Response("broken", { status: 500 });
    }
    return await owners(request);
  });
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  rstest.stubEnv("NEXT_RUNTIME", "nodejs");
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("PORT", new URL(network.origin).port);
  stubStorefrontClient();
  try {
    await register();
    // More than two minutes without OntOS.
    await rstest.waitFor(
      () => {
        rstest.advanceTimersByTime(1000);
        expect(attempts).toBeGreaterThan(30);
      },
      { timeout: 10_000 },
    );
    expect(GET().status).toBe(503);
    away = false;
    rstest.advanceTimersByTime(5000);
    await rstest.waitFor(() => expect(searchAnswered()).toBe(true), { timeout: 10_000 });
    expect(GET().status).toBe(200);
    await rstest.waitFor(() => expect(failed).toContain("/cs/gdpr"));
    expect(GET().status).toBe(200);
  } finally {
    rstest.useRealTimers();
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
}, 30_000);
