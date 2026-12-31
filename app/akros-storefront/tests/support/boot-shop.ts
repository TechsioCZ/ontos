import { expect, rstest } from "@rstest/core";
import { landingAnswered, searchAnswered } from "@/ontos/readiness";
import { activeMarketCatalog, catalogMarket } from "./active-market-catalog";
import { serveHttp } from "./http";
import { ownerDouble, stubStorefrontClient } from "./owner-relay";
import { suggestionRow } from "./suggestion-fixture";

const [association] = activeMarketCatalog.associations;
const [czech] = activeMarketCatalog.markets;
const suspended = { ...czech, lifecycle: "SUSPENDED" };
const slovakRef = { resourceId: "0b3d6c1e-2f4a-4c5b-8d6e-7f8091a2b3c5" };
const slovak = { ...czech, marketCode: "SK", marketRef: slovakRef, supportedLocales: ["sk"] };
const slovakAssociation = { ...association, marketRef: slovakRef };
/** OntOS lists a live Slovak market; the Czech one is missing or suspended. */
export const CZECH_MISSING = { associations: [slovakAssociation], markets: [slovak] };
export const CZECH_SUSPENDED = {
  associations: [association, slovakAssociation],
  markets: [suspended, slovak],
};
const SK_LANDING =
  '<html><a href="/sk/kategoria/skrutky">Skrutky</a><a href="/sk/produkt/skrutka">Skrutka</a><span data-catalog-answered="" hidden=""></span></html>';

/**
 * A shop that starts while OntOS lists `directory`; its pages answer as `page` does.
 *
 * Its warm-up goes on for as long as its process lives, also after its server closed: a round under way still reads
 * OntOS at the address the environment names by then, and the next round is already planned. So a test file starts one
 * shop only. Each file has a process of its own, and the shop ends with it, as a container does.
 */
export const startShop = async (
  brand: "akros" | "sroubshop",
  directory: Pick<typeof activeMarketCatalog, "associations" | "markets">,
  page: (path: string) => Response,
) => {
  const live = directory.markets.find(({ lifecycle }) => lifecycle === "ACTIVE");
  const visited: string[] = [];
  const searched: (string | null)[] = [];
  let directories = 0;
  let feedReads = 0;
  const owners = ownerDouble((owner) => {
    if (owner.owner === "commerce-market-catalog") {
      directories += 1;
      return Response.json(directory);
    }
    feedReads += Number(JSON.stringify(owner.query).includes('"fields":"full"'));
    return Response.json({
      categories: [],
      market: { ...catalogMarket, marketId: live?.marketRef.resourceId },
      products: [],
      revision: 1,
      suggestions: [suggestionRow({ id: "vrut", name: "Vrut", sku: "V" })],
      total: 1,
    });
  });
  const network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/search") {
      searched.push(request.headers.get("x-akros-market-locale"));
      return Response.json({ items: [], total: 0 });
    }
    if (/^\/(?:cs|sk)(?:\/|$)/u.test(pathname)) {
      visited.push(pathname);
      return page(pathname);
    }
    return await owners(request);
  });
  rstest.stubEnv("NEXT_RUNTIME", "nodejs");
  rstest.stubEnv("STOREFRONT_BRAND", brand);
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("PORT", new URL(network.origin).port);
  stubStorefrontClient();
  const instrumentation = await import("@/instrumentation");
  await instrumentation.register();
  return {
    close: async () => {
      await network.idle();
      await network.close();
    },
    directories: () => directories,
    feedReads: () => feedReads,
    searched,
    visited,
  };
};

export const expectSlovakOpening = async (directory: typeof CZECH_MISSING) => {
  const shop = await startShop("sroubshop", directory, (path) =>
    path.startsWith("/sk") ? new Response(SK_LANDING) : new Response("unknown", { status: 404 }),
  );
  try {
    await rstest.waitFor(() => expect(searchAnswered()).toBe(true), { timeout: 10_000 });
    expect(landingAnswered()).toBe(true);
    expect(shop.visited.slice(0, 3)).toEqual([
      "/sk",
      "/sk/kategoria/skrutky",
      "/sk/produkt/skrutka",
    ]);
    expect(shop.searched).toEqual(["sk"]);
  } finally {
    await shop.close();
  }
};

export const expectUnavailableOpening = async (
  brand: "akros" | "sroubshop",
  path: string,
  page: Response,
) => {
  const directory = { associations: [association], markets: [suspended] };
  const shop = await startShop(brand, directory, () => page.clone());
  try {
    await rstest.waitFor(() => expect(landingAnswered()).toBe(true), { timeout: 10_000 });
    expect(shop.visited).toEqual([path]);
    expect(searchAnswered()).toBe(false);
  } finally {
    await shop.close();
  }
};

export const expectClosedWithoutMarket = async (brand: "akros" | "sroubshop") => {
  const shop = await startShop(
    brand,
    { associations: [], markets: [] },
    () => new Response(SK_LANDING),
  );
  try {
    await rstest.waitFor(() => expect(shop.directories()).toBeGreaterThan(1), {
      timeout: 15_000,
    });
    expect(shop.visited).toEqual([]);
    expect(landingAnswered()).toBe(false);
  } finally {
    await shop.close();
  }
};
