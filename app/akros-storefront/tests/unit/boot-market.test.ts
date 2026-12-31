import { afterEach, expect, it, rstest } from "@rstest/core";
import { landingAnswered, markLandingAnswered, searchAnswered } from "@/ontos/readiness";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { suggestionRow } from "../support/suggestion-fixture";

const [association] = activeMarketCatalog.associations;
const [czech] = activeMarketCatalog.markets;
const suspended = { ...czech, lifecycle: "SUSPENDED" };
const slovakRef = { resourceId: "0b3d6c1e-2f4a-4c5b-8d6e-7f8091a2b3c5" };
const slovak = { ...czech, marketCode: "SK", marketRef: slovakRef, supportedLocales: ["sk"] };
const slovakAssociation = { ...association, marketRef: slovakRef };
const SK_LANDING =
  '<html><a href="/sk/kategoria/skrutky">Skrutky</a><a href="/sk/produkt/skrutka">Skrutka</a><span data-catalog-answered="" hidden=""></span></html>';

afterEach(() => {
  Reflect.deleteProperty(globalThis, "ontosLandingAnswered");
  Reflect.deleteProperty(globalThis, "ontosSearchAnswered");
  Reflect.deleteProperty(globalThis, Symbol.for("ontos.akros-storefront.market"));
  rstest.unstubAllEnvs();
  rstest.resetModules();
});

/** A shop that starts while OntOS lists `directory`; its pages answer as `page` does. */
const started = async (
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

it.each([
  ["missing", { associations: [slovakAssociation], markets: [slovak] }],
  ["suspended", { associations: [association, slovakAssociation], markets: [suspended, slovak] }],
])(
  "ŠroubShop opens in its live Slovak market while the Czech one is %s",
  async (_, directory) => {
    const shop = await started("sroubshop", directory, (path) =>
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
  },
  20_000,
);

it.each([
  ["akros", "/cs", new Response("error", { status: 500 })],
  ["sroubshop", "/cs", new Response("<html>unavailable</html>")],
] as const)(
  "%s opens with its unavailable page when OntOS says that its market is suspended",
  async (brand, path, page) => {
    const directory = { associations: [association], markets: [suspended] };
    const shop = await started(brand, directory, () => page.clone());
    try {
      await rstest.waitFor(() => expect(landingAnswered()).toBe(true), { timeout: 10_000 });
      expect(shop.visited).toEqual([path]);
      expect(searchAnswered()).toBe(false);
    } finally {
      await shop.close();
    }
  },
  20_000,
);

it.each(["akros", "sroubshop"] as const)(
  "%s stays closed when OntOS lists no market, whatever its pages answer",
  async (brand) => {
    const shop = await started(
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
  },
  25_000,
);

it("a market that sells nothing yet opens with its own notice", async () => {
  const notice = new Response('<html><section data-market-not-configured=""></section></html>');
  const shop = await started("sroubshop", activeMarketCatalog, () => notice.clone());
  try {
    await rstest.waitFor(() => expect(landingAnswered()).toBe(true), { timeout: 10_000 });
  } finally {
    await shop.close();
  }
}, 20_000);

it("an open shop whose landing lost its products still warms its search, categories and feeds", async () => {
  markLandingAnswered();
  const shop = await started(
    "akros",
    activeMarketCatalog,
    () => new Response('<html><a href="/cs/kategorie/vruty">Vruty</a></html>'),
  );
  try {
    await rstest.waitFor(() => expect(shop.feedReads()).toBeGreaterThan(0), { timeout: 15_000 });
    expect(shop.searched).toEqual(["cs"]);
    expect(shop.visited).toContain("/cs/kategorie/vruty");
    expect(shop.visited).toContain("/cs/blog");
  } finally {
    await shop.close();
  }
}, 25_000);
