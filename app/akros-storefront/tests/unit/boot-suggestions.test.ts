import { expect, it, rstest } from "@rstest/core";
import { register } from "@/instrumentation";
import {
  landingAnswered,
  READY_WITHOUT_SEARCH_S,
  readyForShoppers,
  searchAnswered,
} from "@/ontos/readiness";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { suggestionRow } from "../support/suggestion-fixture";

const LANDING =
  '<html><a href="/cs/kategorie/vruty">Vruty</a><a href="/cs/produkt/vrut">Vrut</a><span data-catalog-answered="" hidden=""></span></html>';

it("renders the first pages, then fills the search, then takes shoppers, and leaves the rest behind them", async () => {
  let outage = true;
  let landingBroken = true;
  const visits: string[] = [];
  const beforeLandingCounts: string[] = [];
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
    if (pathname.startsWith("/cs") || pathname === "/api/ontos/search") {
      visits.push(`${pathname} ${readyForShoppers(0) ? "ready" : "starting"}`);
      if (!landingAnswered()) {
        beforeLandingCounts.push(pathname);
      }
    }
    if (pathname === "/cs" && landingBroken) {
      return new Response("unavailable", { status: 503 });
    }
    if (pathname === "/api/ontos/search") {
      return Response.json({ items: [], total: 0 }, { status: outage ? 503 : 200 });
    }
    return pathname.startsWith("/cs") ? new Response(LANDING) : await owners(request);
  });
  rstest.stubEnv("NEXT_RUNTIME", "nodejs");
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("PORT", new URL(network.origin).port);
  stubStorefrontClient();
  try {
    await register();
    // Without its landing it never takes traffic, however old it gets.
    await rstest.waitFor(() => expect(visits).toEqual(["/cs starting"]), { timeout: 6000 });
    expect(readyForShoppers(READY_WITHOUT_SEARCH_S + 1)).toBe(false);
    landingBroken = false;
    // Without the search it does after a minute.
    await rstest.waitFor(() => expect(refused).toBeGreaterThan(0), { timeout: 10_000 });
    expect(landingAnswered()).toBe(true);
    expect(searchAnswered()).toBe(false);
    expect(readyForShoppers(READY_WITHOUT_SEARCH_S)).toBe(false);
    expect(readyForShoppers(READY_WITHOUT_SEARCH_S + 1)).toBe(true);
    outage = false;
    await rstest.waitFor(() => expect(visits.at(-1)).toMatch(/^\/cs\/.* ready$/u), {
      timeout: 15_000,
    });
    const first = visits.filter((visit) => visit.endsWith("starting"));
    expect(first.slice(1, 4)).toEqual([
      "/cs starting",
      "/cs/kategorie/vruty starting",
      "/cs/produkt/vrut starting",
    ]);
    // The landing counts only once the pages a shopper opens next were opened too.
    expect(beforeLandingCounts).toEqual(["/cs", "/cs", "/cs/kategorie/vruty", "/cs/produkt/vrut"]);
    expect(first.at(-1)).toBe("/api/ontos/search starting");
    expect(first).not.toContain("/cs/blog starting");
  } finally {
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
}, 45_000);
