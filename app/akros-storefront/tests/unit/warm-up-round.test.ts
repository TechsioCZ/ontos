import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, rstest } from "@rstest/core";
import { register } from "@/instrumentation";
import { createSharedReader } from "@/ontos/shared-read";
import { isWarmUpVisit, warmUpHeaders } from "@/ontos/shopper-requests";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { suggestionRow } from "../support/suggestion-fixture";

const CATEGORIES = Array.from({ length: 12 }, (_, index) => `/cs/kategorie/skupina-${index}`);
const links = CATEGORIES.map((path) => `<a href="${path}">x</a>`).join("");
const LANDING = `<html>${links}<span data-catalog-answered="" hidden=""></span></html>`;

afterEach(() => {
  Reflect.deleteProperty(globalThis, "ontosLandingAnswered");
  Reflect.deleteProperty(globalThis, "ontosSearchAnswered");
});

it("reads the stale answers of a round one at a time and opens a page only when the last one's reads ended", async () => {
  const owners = ownerDouble((owner) =>
    Response.json(
      owner.owner === "commerce-market-catalog"
        ? activeMarketCatalog
        : {
            categories: [],
            market: catalogMarket,
            products: [],
            revision: 1,
            suggestions: [suggestionRow({ id: "vrut", name: "Vrut", sku: "V" })],
            total: 1,
          },
    ),
  );
  const shared = createSharedReader<string>();
  let running = 0;
  let together = 0;
  const reads: string[] = [];
  const load = (key: string) => async () => {
    reads.push(key);
    running += 1;
    together = Math.max(together, running);
    await delay(20);
    running -= 1;
    return key;
  };
  const visited: string[] = [];
  const runningAtVisit: number[] = [];
  // Two stale answers a page, as a category has its listing and the tree: the page is served without waiting for them.
  const page = async (path: string) => {
    visited.push(path);
    runningAtVisit.push(running);
    await Promise.all(
      ["listing", "tree"].map(
        async (part) =>
          await shared(`${path} ${part}`, 0, load(`${path} ${part}`), { stale: true }),
      ),
    );
    return new Response(path === "/cs" ? LANDING : "<html></html>");
  };
  const network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/search") {
      return Response.json({ items: [], total: 0 });
    }
    return pathname.startsWith("/cs") ? await page(pathname) : await owners(request);
  });
  const texts = [
    "blog",
    "novinky-a-akce",
    "kontakty",
    "faq",
    "o-nas",
    "obchodni-podminky",
    "gdpr",
    "reklamace",
    "doprava-a-platba",
  ].map((slug) => `/cs/${slug}`);
  await Promise.all(["/cs", ...texts, ...CATEGORIES].map(page));
  await delay(100);
  visited.length = 0;
  runningAtVisit.length = 0;
  reads.length = 0;
  together = 0;
  rstest.stubEnv("NEXT_RUNTIME", "nodejs");
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("PORT", new URL(network.origin).port);
  stubStorefrontClient();
  try {
    await register();
    await rstest.waitFor(
      () => expect(reads).toHaveLength(2 * (2 + texts.length + CATEGORIES.length)),
      {
        timeout: 15_000,
      },
    );
    // The landing once more behind the opening: only then it reads for the first signed-in customer.
    expect(visited.toSorted()).toEqual(["/cs", "/cs", ...texts, ...CATEGORIES].toSorted());
    expect(together).toBe(1);
    expect(new Set(runningAtVisit)).toEqual(new Set([0]));
  } finally {
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
}, 30_000);

it("warms the products but none of the texts in ŠroubShop, and says that its search failed", async () => {
  const owners = ownerDouble((owner) =>
    Response.json(
      owner.owner === "commerce-market-catalog"
        ? activeMarketCatalog
        : {
            categories: [],
            market: catalogMarket,
            products: [],
            revision: 1,
            suggestions: [suggestionRow({ id: "vrut", name: "Vrut", sku: "V" })],
            total: 1,
          },
    ),
  );
  const visited: string[] = [];
  const recognised: boolean[] = [];
  let searches = 0;
  const network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/search" || pathname.startsWith("/cs")) {
      recognised.push(isWarmUpVisit(request.headers));
    }
    if (pathname === "/api/ontos/search") {
      searches += 1;
      return Response.json({ items: [], total: 0 }, { status: searches === 1 ? 503 : 200 });
    }
    if (!pathname.startsWith("/cs")) {
      return await owners(request);
    }
    visited.push(pathname);
    return new Response(pathname === "/cs" ? LANDING : "<html></html>");
  });
  rstest.stubEnv("NEXT_RUNTIME", "nodejs");
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("PORT", new URL(network.origin).port);
  stubStorefrontClient();
  const logged = rstest.spyOn(console, "log").mockImplementation(() => {});
  try {
    rstest.resetModules();
    const instrumentation = await import("@/instrumentation");
    await instrumentation.register();
    await rstest.waitFor(() => expect(visited).toHaveLength(3 + 1 + CATEGORIES.length), {
      timeout: 20_000,
    });
    // The category opened before the shop took traffic is not opened again by the round.
    const [first, ...others] = CATEGORIES;
    expect(visited).toEqual(["/cs", first, "/cs", "/cs", "/cs/novinky-a-akce", ...others]);
    // The hook is a copy of its own here, as its bundle is in the server: the pages still know its visits, and it never
    // logs what they know them by.
    expect(new Set(recognised)).toEqual(new Set([true]));
    const marks = Object.entries(warmUpHeaders()).filter(([name]) => name !== "user-agent");
    expect(marks).toHaveLength(1);
    expect(logged.mock.calls.flat().join(" ")).not.toContain(marks[0]?.[1]);
    expect(logged.mock.calls.flat().join(" ")).toContain(
      "AKROS warm-up could not search: status 503",
    );
  } finally {
    logged.mockRestore();
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
}, 30_000);
