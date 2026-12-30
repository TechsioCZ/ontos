import "next/dist/client/app-bootstrap";
import { publicAppRouterInstance } from "next/dist/client/components/app-router-instance";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";
import { toaster } from "@techsio/ui-kit/molecules/toast";
import { CategoryFilters } from "@/components/category-filters";
import { AddToCartButton } from "@/features/cart/add-to-cart-button";
import { CartNotifications } from "@/features/cart/cart-notifications";
import { CartProvider } from "@/features/cart/cart-provider";
import { FavoriteButton } from "@/features/favorites/favorite-button";
import { favoritesStorageKey } from "@/features/favorites/favorite-references";
import type { ClientMarket } from "@/ontos/market-context";
import { browserAt, serveHttp } from "../support/http";
import { SroubshopMarket } from "../support/sroubshop-market";

const english: ClientMarket = {
  configured: true,
  countries: [],
  currency: "EUR",
  formatLocale: "en-GB",
  locale: "en",
  marketCode: "AKROS-EU",
};
const slovak: ClientMarket = {
  ...english,
  countries: ["SK"],
  formatLocale: "sk-SK",
  locale: "sk",
  marketCode: "AKROS-SK",
};

const item = {
  imageAlt: "Washer",
  imageSrc: "/washer.png",
  minimumQuantity: 1,
  name: "Washer",
  priceMinor: 84,
  productId: "product-washer",
  sku: "10093300",
  slug: "washer",
  stockCount: 32_500,
  unit: "ks",
};

afterEach(() => {
  cleanup();
  toaster.remove();
  localStorage.removeItem(favoritesStorageKey);
});

it("shows the category query and announces the English result count", () => {
  render(
    <SroubshopMarket market={english}>
      <AppRouterContext.Provider value={publicAppRouterInstance}>
        <CategoryFilters count={0} filters={{ q: "DIN" }} pathname="/kategorie/vrut" />
      </AppRouterContext.Provider>
    </SroubshopMarket>,
  );
  expect(screen.getByRole("searchbox", { name: "Name or SKU" })).toHaveProperty("value", "DIN");
  const count = screen.getByText(/Products found:/u);
  expect(count.textContent).toMatch(/Products found:\s*0/u);
  expect(count.getAttribute("aria-live")).toBe("polite");
  expect(screen.getByTestId("category-product-list").getAttribute("aria-busy")).toBe("false");
});

it("names the favourite action and announces its changed state in English", () => {
  render(
    <SroubshopMarket market={english}>
      <FavoriteButton
        productId="product-hex-bolt"
        productName="DIN 933/A2"
        productSlug="hex-bolt"
        variantId={null}
      />
    </SroubshopMarket>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Save DIN 933/A2 to favourites", pressed: false }),
  );
  expect(
    screen.getByRole("button", { name: "Remove DIN 933/A2 from favourites", pressed: true }),
  ).toBeTruthy();
});

it("links an English addition to its cart and explains a failed Slovak addition", async () => {
  const network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST") {
      return new Response(null, { status: 404 });
    }
    if (request.headers.get("x-akros-market-locale") === "sk") {
      return new Response(null, { status: 503 });
    }
    const { cart } = await request.json();
    return Response.json({ canCheckout: true, cart, issues: [], priceChanged: false });
  });
  const add = (market: ClientMarket, name: string) => {
    browserAt(`${network.origin}/${market.locale}/`);
    render(
      <SroubshopMarket market={market}>
        <CartProvider storage={null}>
          <AddToCartButton item={item} quantity={3} />
          <CartNotifications />
        </CartProvider>
      </SroubshopMarket>,
    );
    fireEvent.click(screen.getByRole("button", { name }));
  };
  try {
    add(english, "Add to cart: Washer");
    const cartLink = await screen.findByRole("link", { name: "View cart" });
    expect(cartLink.getAttribute("href")).toBe("/en/cart");
    expect(screen.getByText("Added 3 ks.")).toBeTruthy();
    cleanup();
    toaster.remove();
    add(slovak, "Pridať do košíka: Washer");
    const refusalMessage = await screen.findByRole("alert");
    expect(refusalMessage.textContent).toContain("Tovar nebol pridaný.");
    expect(screen.queryByRole("link")).toBeNull();
  } finally {
    cleanup();
    await network.idle();
    await network.close();
  }
});
