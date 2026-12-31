import { Suspense } from "react";
import { prerender } from "react-dom/static.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { expect, it, rstest } from "@rstest/core";
import HomePage from "@/app/(home)/page";
import { GET } from "@/app/api/ontos/ready/route";
import { CartProvider } from "@/features/cart/cart-provider";
import { register } from "@/instrumentation";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { StorefrontProviders } from "../support/storefront";
import { suggestionRow } from "../support/suggestion-fixture";

/** The real landing as Next streams it: behind `(home)/loading.tsx`, with status 200 also when its products fail. */
const landing = async (origin: string) => {
  const context = nextRequest(`${origin}/cs`, {
    headers: { host: new URL(origin).host, "x-akros-market-locale": "cs" },
  });
  try {
    return await context.run(async () => {
      const { default: singletonRouter } = await import("next/router");
      const router = adaptForAppRouterInstance(singletonRouter);
      const { prelude } = await prerender(
        <AppRouterContext.Provider value={router}>
          <StorefrontProviders>
            <CartProvider storage={null}>
              <Suspense fallback="Loading">{await HomePage()}</Suspense>
            </CartProvider>
          </StorefrontProviders>
        </AppRouterContext.Provider>,
        { onError: () => {}, progressiveChunkSize: Number.MAX_SAFE_INTEGER },
      );
      return await new Response(prelude).text();
    });
  } finally {
    await context.close();
  }
};

it("does not take traffic while Merchandise fails behind a landing that answers 200, and does once it answers", async () => {
  let failing = true;
  const statuses: number[] = [];
  const asked: number[] = [];
  const owners = ownerDouble((owner) => {
    if (owner.owner === "commerce-market-catalog") {
      return Response.json(activeMarketCatalog);
    }
    return failing
      ? Response.json({ code: "unavailable" }, { status: 500 })
      : Response.json({
          categories: [],
          homepageFeaturedProductIds: [],
          market: catalogMarket,
          products: [],
          revision: 1,
          suggestions: [suggestionRow({ id: "vrut", name: "Vrut", sku: "V" })],
          total: 1,
        });
  });
  const network = await serveHttp(async (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/cs") {
      asked.push(performance.now());
      const page = new Response(await landing(url.origin));
      statuses.push(page.status);
      return page;
    }
    if (url.pathname === "/api/ontos/search") {
      return Response.json({ items: [], total: 0 });
    }
    return url.pathname.startsWith("/cs/") ? new Response("<html></html>") : await owners(request);
  });
  rstest.stubEnv("NEXT_RUNTIME", "nodejs");
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("PORT", new URL(network.origin).port);
  stubStorefrontClient();
  // However old the process gets.
  rstest.spyOn(process, "uptime").mockReturnValue(170);
  try {
    await register();
    await rstest.waitFor(() => expect(statuses).toHaveLength(2), { timeout: 20_000 });
    expect(statuses).toEqual([200, 200]);
    // OntOS is not flooded while it is away.
    expect(asked[1] - asked[0]).toBeGreaterThan(4900);
    expect(GET().status).toBe(503);
    failing = false;
    await rstest.waitFor(() => expect(GET().status).toBe(200), { timeout: 20_000 });
  } finally {
    rstest.restoreAllMocks();
    await network.idle();
    await network.close();
    rstest.unstubAllEnvs();
  }
}, 60_000);
