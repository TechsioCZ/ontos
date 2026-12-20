import { cleanup, render, screen } from "@testing-library/react";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { afterEach, expect, it } from "@rstest/core";
import EmailVerificationPage from "@/app/overeni-emailu/page";
import { CartProvider } from "@/features/cart/cart-provider";
import { CatalogProvider } from "@/ontos/catalog-provider";
import { nextRequest } from "../support/next-request";
import { StorefrontProviders } from "../support/storefront";

afterEach(cleanup);

const unexpectedNavigation = (): never => {
  throw new Error("Unexpected navigation");
};
const router = {
  back: unexpectedNavigation,
  bfcacheId: "verification-landing",
  forward: unexpectedNavigation,
  hmrRefresh: unexpectedNavigation,
  prefetch: unexpectedNavigation,
  push: unexpectedNavigation,
  refresh: unexpectedNavigation,
  replace: unexpectedNavigation,
};

const landing = async (stav?: string | string[]) => {
  const request = nextRequest("http://shop.test/cs/overeni-emailu", {
    headers: { "x-akros-market-locale": "cs" },
  });
  try {
    const page = await request.run(() =>
      EmailVerificationPage({ searchParams: Promise.resolve({ stav }) }),
    );
    render(
      <AppRouterContext.Provider value={router}>
        <PathnameContext.Provider value="/cs/overeni-emailu">
          <CatalogProvider
            snapshot={{
              catalog: { homepageFeaturedProductIds: [], products: [] },
              categories: { categories: [] },
            }}
          >
            <CartProvider storage={null}>{page}</CartProvider>
          </CatalogProvider>
        </PathnameContext.Provider>
      </AppRouterContext.Provider>,
      { wrapper: StorefrontProviders },
    );
  } finally {
    await request.close();
  }
};

it("offers the login page after successful verification", async () => {
  await landing("overeno");
  expect(document.querySelector("#verification-resend-email")).toBeNull();
  expect(
    screen
      .getByRole("heading", { level: 1 })
      .closest("section")
      ?.querySelector("a")
      ?.getAttribute("href"),
  ).toBe("/cs/prihlaseni");
});

it.each([undefined, "neplatne", "unknown", ["overeno", "neplatne"]])(
  "never presents missing, invalid or ambiguous verification status %j as success",
  async (status) => {
    await landing(status);
    expect(document.querySelector("#verification-resend-email")).not.toBeNull();
    expect(
      screen
        .getByRole("heading", { level: 1 })
        .closest("section")
        ?.querySelector('a[href="/cs/kontakty"]')
        ?.getAttribute("href"),
    ).toBe("/cs/kontakty");
  },
);
