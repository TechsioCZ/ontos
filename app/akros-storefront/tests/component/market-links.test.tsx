import { cleanup, render, screen, waitFor } from "@testing-library/react";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { afterEach, describe, expect, it } from "@rstest/core";

import StoreLink from "@/components/store-link";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { useMoney } from "@/ontos/market-context";
import type { ClientMarket } from "@/ontos/market-context";
import type { LiveMarket } from "@/sroubshop/markets";
import { MarketSwitcher } from "@/sroubshop/market-switcher";
import { SroubshopMarket } from "../support/sroubshop-market";

const live: LiveMarket[] = [
  { currency: "CZK", label: "CZ", locale: "cs", marketCode: "AKROS-CZ" },
  { currency: "EUR", label: "SK", locale: "sk", marketCode: "AKROS-SK" },
  { currency: "EUR", label: "EN", locale: "en", marketCode: "AKROS-EU" },
];
const slovak: ClientMarket = {
  configured: true,
  countries: ["SK"],
  currency: "EUR",
  formatLocale: "sk",
  locale: "sk",
  marketCode: "AKROS-SK",
};

const cartLine = {
  imageAlt: "Vrut",
  imageSrc: "/v.png",
  minimumQuantity: 1,
  name: "Vrut",
  priceMinor: 123,
  productId: "p",
  quantity: 2,
  sku: "V-1",
  slug: "vrut",
  stockCount: 10,
  unit: "ks",
};
const storedCart = (priceMinor: number) =>
  JSON.stringify({
    lines: [{ ...cartLine, priceMinor }],
    version: 3,
  });

const CartPrice = () => {
  const { cart, ready } = useCart();
  return (
    <input
      data-testid="price"
      readOnly
      type="hidden"
      value={ready ? cart.lines[0]?.priceMinor : ""}
    />
  );
};

const searchQuery = new URLSearchParams("q=DIN 934&page=2");
const categoryQuery = new URLSearchParams("q=matice&page=3");

const hrefs = () => screen.getAllByRole("link").map((link) => link.getAttribute("href"));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const Currency = () => (
  <input data-testid="currency" readOnly type="hidden" value={useMoney().currency} />
);

describe("market links", () => {
  it("requires market context and propagates currency-only changes", () => {
    expect(() => render(<Currency />)).toThrow(Error);
    const view = render(
      <SroubshopMarket market={slovak}>
        <Currency />
      </SroubshopMarket>,
    );
    expect(screen.getByTestId("currency")).toHaveProperty("value", "EUR");
    view.rerender(
      <SroubshopMarket market={{ ...slovak, currency: "CZK" }}>
        <Currency />
      </SroubshopMarket>,
    );
    expect(screen.getByTestId("currency")).toHaveProperty("value", "CZK");
  });
  it("prefixes internal store links with the market locale", () => {
    render(
      <SroubshopMarket market={slovak}>
        <StoreLink href="/kosik">Košík</StoreLink>
        <StoreLink href="/">Domov</StoreLink>
        <StoreLink href={{ pathname: "/vyhledavani", query: { q: "vrut" } }}>Hľadať</StoreLink>
        <StoreLink href="/sk/kontakty">Kontakty</StoreLink>
        <StoreLink href="https://www.akroscz.cz/">Výroba</StoreLink>
      </SroubshopMarket>,
    );
    expect(hrefs()).toEqual([
      "/sk/kosik",
      "/sk",
      "/sk/vyhladavanie?q=vrut",
      "/sk/kontakty",
      "https://www.akroscz.cz/",
    ]);
  });

  it("keeps hrefs unprefixed outside a market", () => {
    render(<StoreLink href="/kosik">Košík</StoreLink>);
    expect(screen.getByRole("link").getAttribute("href")).toBe("/kosik");
  });

  it("lists the live markets as full-page links, marking the current one", () => {
    render(
      <SroubshopMarket market={slovak}>
        <MarketSwitcher live={live} />
      </SroubshopMarket>,
    );
    const switcher = screen.getByRole("navigation");
    const links = [...switcher.querySelectorAll("a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/cs", "/sk", "/en"]);
    expect(switcher.querySelector('a[aria-current="page"]')?.getAttribute("href")).toBe("/sk");
  });

  it("keeps the search query and page when switching market or category", () => {
    render(
      <PathnameContext.Provider value="/sk/vyhladavanie">
        <SearchParamsContext.Provider value={searchQuery}>
          <SroubshopMarket market={slovak}>
            <MarketSwitcher live={live} />
          </SroubshopMarket>
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>,
    );
    expect(hrefs()).toContain("/en/search?q=DIN+934&page=2");
    expect(hrefs()).toContain("/cs/vyhledavani?q=DIN+934&page=2");
    cleanup();
    render(
      <PathnameContext.Provider value="/en/category/matice">
        <SearchParamsContext.Provider value={categoryQuery}>
          <SroubshopMarket market={slovak}>
            <MarketSwitcher live={live} />
          </SroubshopMarket>
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>,
    );
    expect(hrefs()).toContain("/sk/kategoria/matice?q=matice&page=3");
  });
});

describe("market carts", () => {
  it("stores the carts of each market under their own key", async () => {
    const storage = window.localStorage;
    storage.clear();
    storage.setItem("akros-demo-cart-v3:AKROS-CZ", storedCart(12_100));
    storage.setItem("akros-demo-cart-v3:AKROS-SK", storedCart(480));
    render(
      <SroubshopMarket market={slovak}>
        <CartProvider storage={storage} storageScope="AKROS-SK">
          <CartPrice />
        </CartProvider>
      </SroubshopMarket>,
    );
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("price").value).toBe("480"));
    // The Czech market's carts are untouched by the Slovak document.
    expect(storage.getItem("akros-demo-cart-v3:AKROS-CZ")).toBe(storedCart(12_100));
    expect(
      JSON.parse(storage.getItem("akros-demo-cart-v3:AKROS-SK") ?? "{}").lines[0].priceMinor,
    ).toBe(480);
    expect(storage.getItem("akros-demo-cart-v3")).toBeNull();
  });
});
