import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { renderToReadableStream } from "react-dom/server.edge";
import AccountPage from "@/app/muj-ucet/page";
import { CartProvider } from "@/features/cart/cart-provider";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { stubStorefrontClient } from "../support/owner-relay";
import { storefrontApiDouble } from "../support/storefront-api";
import { StorefrontProviders } from "../support/storefront";

const ignore = () => {};
const router = {
  back: ignore,
  bfcacheId: "account-profile-stream",
  forward: ignore,
  prefetch: ignore,
  push: ignore,
  refresh: ignore,
  replace: ignore,
};
const customer = {
  email: "customer@example.test",
  id: "customer",
  name: "Customer",
  partyId: "party",
  tenantId: "tenant",
};
let network: Awaited<ReturnType<typeof serveHttp>>;
let account: ReturnType<typeof Promise.withResolvers<Response>>;
let addresses: ReturnType<typeof Promise.withResolvers<Response>>;
let addressesAsked: ReturnType<typeof Promise.withResolvers<boolean>>;

beforeEach(async () => {
  account = Promise.withResolvers<Response>();
  addresses = Promise.withResolvers<Response>();
  addressesAsked = Promise.withResolvers<boolean>();
  network = await serveHttp(
    storefrontApiDouble(async ({ path }) => {
      if (path === "/portal-account") {
        return await account.promise;
      }
      if (path === "/portal-account/addresses") {
        addressesAsked.resolve(true);
        return await addresses.promise;
      }
      if (path === "/portal-account/profile") {
        return Response.json({
          contactEmail: "contact@example.test",
          displayName: "Jana Nováková",
          phone: "",
          version: "a".repeat(64),
        });
      }
      return new Response(null, { status: 404 });
    }),
  );
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
});
afterEach(async () => {
  account.resolve(new Response(null, { status: 503 }));
  addresses.resolve(new Response(null, { status: 503 }));
  await network.close();
  rstest.unstubAllEnvs();
});

it("shows the profile before a slow address book, and neither before admission", async () => {
  const request = nextRequest(`${network.origin}/cs/muj-ucet`);
  request.request.headers.set("cookie", "commerce-portal.session_token=fixture");
  request.request.headers.set("host", "shop.test");
  request.request.headers.set("x-akros-market-locale", "cs");
  try {
    await request.run(async () => {
      let admitted = false;
      const open = async () => {
        const element = await AccountPage({});
        admitted = true;
        return element;
      };
      const page = open();
      await addressesAsked.promise;
      expect(admitted).toBe(false);
      account.resolve(Response.json({ account: customer, state: "authenticated" }));
      const stream = await renderToReadableStream(
        <AppRouterContext.Provider value={router}>
          <PathnameContext.Provider value="/cs/muj-ucet">
            <StorefrontProviders>
              <CartProvider storage={null}>{await page}</CartProvider>
            </StorefrontProviders>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
      );
      const decoder = new TextDecoder();
      let html = "";
      let profileFirst = false;
      for await (const chunk of stream) {
        html += decoder.decode(chunk, { stream: true });
        if (!profileFirst && html.includes("Jana Nováková")) {
          profileFirst = true;
          expect(html).not.toContain("Dlouhá 1");
          addresses.resolve(
            Response.json({
              addresses: [
                {
                  addressId: "address-1",
                  postalAddress: {
                    addressLine1: "Dlouhá 1",
                    city: "Praha",
                    countryCode: "CZ",
                    postalCode: "11000",
                  },
                  purposes: ["DELIVERY"],
                  revision: 1,
                  source: "STOREFRONT",
                },
              ],
              defaults: { revision: 0 },
            }),
          );
        }
      }
      expect(profileFirst).toBe(true);
      expect(html).toContain("Dlouhá 1");
    });
  } finally {
    await request.close();
  }
});
