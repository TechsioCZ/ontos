import { expect, it, rstest } from "@rstest/core";
import OrderHistoryPage from "@/app/historie-objednavek/page";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { stubStorefrontClient } from "../support/owner-relay";
import { storefrontApiDouble } from "../support/storefront-api";

it("starts history during admission but refuses the page if the session has expired", async () => {
  const admission = Promise.withResolvers<Response>();
  const orders = Promise.withResolvers<boolean>();
  const reads: string[] = [];
  const network = await serveHttp(
    storefrontApiDouble(async ({ path }) => {
      reads.push(path);
      if (path === "/portal-account") {
        return await admission.promise;
      }
      if (path === "/currency-aware/merchandise/customer-orders") {
        orders.resolve(true);
        return Response.json({ orders: [], totalOrders: 0 });
      }
      return new Response(null, { status: 404 });
    }),
  );
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  const request = nextRequest(`${network.origin}/cs/historie-objednavek`, {
    headers: {
      cookie: "commerce-portal.session_token=fixture-only",
      host: "shop.test",
      "x-akros-market-locale": "cs",
    },
  });
  try {
    await request.run(async () => {
      const page = OrderHistoryPage({ searchParams: Promise.resolve({}) });
      const refused = expect(page).rejects.toThrow("NEXT_REDIRECT");
      await orders.promise;
      admission.resolve(Response.json({ account: null, state: "anonymous" }));
      await refused;
      expect(reads.toSorted()).toEqual([
        "/currency-aware/merchandise/customer-orders",
        "/portal-account",
      ]);
    });
  } finally {
    admission.resolve(new Response(null, { status: 503 }));
    await request.close();
    await network.close();
    rstest.unstubAllEnvs();
  }
});
