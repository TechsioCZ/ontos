import { cleanup, render, screen, waitFor } from "@testing-library/react";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { afterEach, describe, expect, it } from "vitest";

import StoreLink from "@/components/store-link";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { MarketProvider, useFormatPrice } from "@/ontos/market-context";
import type { ClientMarket } from "@/ontos/market-context";
import { MarketSwitcher } from "@/ontos/market-switcher";

const live: ClientMarket["live"] = [
  { currency: "CZK", label: "CZ", locale: "cs", marketCode: "AKROS-CZ" },
  { currency: "EUR", label: "SK", locale: "sk", marketCode: "AKROS-SK" },
  { currency: "EUR", label: "EN", locale: "en", marketCode: "AKROS-EU" },
];
const slovak: ClientMarket = {
  configured: true,
  countries: ["SK"],
  currency: "EUR",
  formatLocale: "sk",
  live,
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
    activeCartId: "default",
    carts: [
      {
        cart: { lines: [{ ...cartLine, priceMinor }], version: 3 },
        id: "default",
        name: "Výchozí košík",
      },
    ],
    version: 1,
  });

const Price = () => <output>{useFormatPrice()(123)}</output>;

const CartPrice = () => {
  const { cart, ready } = useCart();
  const formatPrice = useFormatPrice();
  return (
    <output aria-label="Cena">{ready ? formatPrice(cart.lines[0]?.priceMinor ?? 0) : ""}</output>
  );
};

const searchQuery = new URLSearchParams("q=DIN 934&page=2");
const categoryQuery = new URLSearchParams("sort=price-asc&page=3");

const href = (name: string) => screen.getByRole("link", { name }).getAttribute("href");

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("market links", () => {
  it("requires a market and updates prices when only its currency changes", () => {
    expect(() => render(<Price />)).toThrow("MarketProvider");
    const view = render(
      <MarketProvider market={slovak}>
        <Price />
      </MarketProvider>,
    );
    expect(view.container.textContent).toMatch(/1,23\s€/u);
    view.rerender(
      <MarketProvider market={{ ...slovak, currency: "CZK" }}>
        <Price />
      </MarketProvider>,
    );
    expect(view.container.textContent).toMatch(/1,23\s(?:CZK|Kč)/u);
  });
  it("prefixes internal store links with the market locale", () => {
    render(
      <MarketProvider market={slovak}>
        <StoreLink href="/kosik">Košík</StoreLink>
        <StoreLink href="/">Domov</StoreLink>
        <StoreLink href={{ pathname: "/vyhledavani", query: { q: "vrut" } }}>Hľadať</StoreLink>
        <StoreLink href="/sk/kontakty">Kontakty</StoreLink>
        <StoreLink href="https://www.akroscz.cz/">Výroba</StoreLink>
      </MarketProvider>,
    );
    expect(href("Košík")).toBe("/sk/kosik");
    expect(href("Domov")).toBe("/sk");
    expect(href("Hľadať")).toBe("/sk/vyhladavanie?q=vrut");
    expect(href("Kontakty")).toBe("/sk/kontakty");
    expect(href("Výroba")).toBe("https://www.akroscz.cz/");
  });

  it("keeps hrefs unprefixed outside a market", () => {
    render(<StoreLink href="/kosik">Košík</StoreLink>);
    expect(screen.getByRole("link", { name: "Košík" }).getAttribute("href")).toBe("/kosik");
  });

  it("lists the live markets as full-page links, marking the current one", () => {
    render(
      <MarketProvider market={slovak}>
        <MarketSwitcher />
      </MarketProvider>,
    );
    const switcher = screen.getByRole("navigation", { name: "Trh a jazyk" });
    const links = [...switcher.querySelectorAll("a")];
    expect(
      links.map((link) => [link.textContent?.replaceAll("\u00A0", " "), link.getAttribute("href")]),
    ).toEqual([
      ["CZ · Kč", "/cs"],
      ["SK · €", "/sk"],
      ["EN · €", "/en"],
    ]);
    expect(links[1].getAttribute("aria-current")).toBe("page");
  });

  it("keeps the search query, filters and page when switching the market", () => {
    render(
      <PathnameContext.Provider value="/sk/vyhladavanie">
        <SearchParamsContext.Provider value={searchQuery}>
          <MarketProvider market={slovak}>
            <MarketSwitcher />
          </MarketProvider>
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>,
    );
    expect(href("EN · €")).toBe("/en/search?q=DIN+934&page=2");
    expect(href("CZ · Kč")).toBe("/cs/vyhledavani?q=DIN+934&page=2");
    cleanup();
    render(
      <PathnameContext.Provider value="/en/category/matice">
        <SearchParamsContext.Provider value={categoryQuery}>
          <MarketProvider market={slovak}>
            <MarketSwitcher />
          </MarketProvider>
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>,
    );
    expect(href("SK · €")).toBe("/sk/kategoria/matice?sort=price-asc&page=3");
  });
});

describe("market carts", () => {
  it("stores the carts of each market under their own key", async () => {
    const storage = window.localStorage;
    storage.clear();
    storage.setItem("akros-demo-carts-v1:AKROS-CZ", storedCart(12_100));
    storage.setItem("akros-demo-carts-v1:AKROS-SK", storedCart(480));
    render(
      <MarketProvider market={slovak}>
        <CartProvider storage={storage} storageScope="AKROS-SK">
          <CartPrice />
        </CartProvider>
      </MarketProvider>,
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Cena").textContent?.replaceAll("\u00A0", " ")).toBe("4,80 €"),
    );
    await waitFor(() =>
      expect(
        JSON.parse(storage.getItem("akros-demo-cart-v3:AKROS-SK") ?? "{}").lines[0].priceMinor,
      ).toBe(480),
    );
    // The Czech market's carts are untouched by the Slovak document.
    expect(
      JSON.parse(storage.getItem("akros-demo-carts-v1:AKROS-CZ") ?? "{}").carts[0].cart.lines[0]
        .priceMinor,
    ).toBe(12_100);
    expect(storage.getItem("akros-demo-carts-v1:AKROS-CZ")).toBe(storedCart(12_100));
    expect(
      JSON.parse(storage.getItem("akros-demo-carts-v1:AKROS-SK") ?? "{}").carts[0].cart.lines[0]
        .priceMinor,
    ).toBe(480);
    expect(storage.getItem("akros-demo-cart-v3")).toBeNull();
    expect(storage.getItem("akros-demo-carts-v1")).toBeNull();
  });
});
