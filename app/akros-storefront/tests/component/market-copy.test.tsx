import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CategoryFilters } from "@/components/category-filters";
import { AddressStep } from "@/features/checkout/address-step";
import { ProductDetailActions } from "@/components/product-detail-actions";
import { CartProvider } from "@/features/cart/cart-provider";
import { CartNotifications } from "@/features/cart/cart-notifications";
import { AddToCartButton } from "@/features/cart/add-to-cart-button";
import { toaster } from "@techsio/ui-kit/molecules/toast";
import { cs } from "@/i18n/cs";
import { CZK_MONEY, priceUnavailableText } from "@/lib/format";
import { ProductPurchaseForm } from "@/features/cart/product-purchase-form";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";
import { FavoriteButton } from "@/features/favorites/favorite-button";
import { parseCategoryFilters } from "@/ontos/category-filters";
import { MarketProvider } from "@/ontos/market-context";
import type { ClientMarket } from "@/ontos/market-context";
import type { CatalogProduct, CatalogProductVariant } from "@/ontos/catalog-types";

import { browserAt, serveHttp } from "../support/http";
// Initialize Next's own browser runtime before mounting its real router.
import "next/dist/client/app-bootstrap";
import { NextRouter } from "../support/router";

const live: ClientMarket["live"] = [
  { currency: "CZK", label: "CZ", locale: "cs", marketCode: "AKROS-CZ" },
  { currency: "EUR", label: "SK", locale: "sk", marketCode: "AKROS-SK" },
  { currency: "EUR", label: "EN", locale: "en", marketCode: "AKROS-EU" },
];

const marketSettings = {
  cs: { formatLocale: "cs-CZ", marketCode: "AKROS-CZ" },
  en: { formatLocale: "en-GB", marketCode: "AKROS-EU" },
  sk: { formatLocale: "sk-SK", marketCode: "AKROS-SK" },
};

const market = (locale: "cs" | "sk" | "en", currency: "CZK" | "EUR"): ClientMarket => ({
  configured: true,
  currency,
  formatLocale: marketSettings[locale].formatLocale,
  live,
  locale,
  marketCode: marketSettings[locale].marketCode,
});

const skMarket = market("sk", "EUR");
const enMarket = market("en", "EUR");

const variants: CatalogProductVariant[] = [
  {
    id: "item-1",
    isAction: false,
    isNew: false,
    isRecommended: false,
    isSale: false,
    label: "M 2 × 5",
    minimumQuantity: 10,
    parameters: [],
    priceMinor: 84,
    priceTiers: [],
    sku: "10093300020005",
    sourceId: "1",
    stockCount: 24_000,
    unit: "ks",
  },
  {
    id: "item-2",
    isAction: false,
    isNew: false,
    isRecommended: false,
    isSale: false,
    label: "M 4 × 16",
    minimumQuantity: 10,
    parameters: [],
    priceMinor: 194,
    priceTiers: [],
    sku: "10093300040016",
    sourceId: "2",
    stockCount: 0,
    unit: "ks",
  },
];

const priced = (reason: string) =>
  variants.map((variant, index) =>
    index === 0 ? { ...variant, priceUnavailableReason: reason } : variant,
  );

const product: CatalogProduct = {
  categoryId: "bolts",
  currency: "EUR",
  description: "",
  detail: { descriptionParagraphs: [], parameters: [], priceTiers: [], variants },
  featuredPosition: null,
  id: "product-hex-bolt",
  imageAlt: "Bolt",
  imageSrc: "/bolt.png",
  isAction: false,
  isNew: false,
  isRecommended: false,
  isSale: false,
  minimumQuantity: 1,
  name: "DIN 933/A2",
  priceMinor: 84,
  sku: "10093300",
  slug: "hex-bolt",
  stockCount: 32_500,
  unit: "ks",
  variantSummary: { count: 2, minGrossPriceMinor: 84, stockOnHand: 32_500, units: ["ks"] },
};

const cartLine = {
  imageAlt: "Bolt",
  imageSrc: "/bolt.png",
  minimumQuantity: 1,
  name: "DIN 933/A2",
  priceMinor: 84,
  productId: "product-hex-bolt",
  quantity: 2,
  sku: "10093300",
  slug: "hex-bolt",
  stockCount: 32_500,
  unit: "ks",
};

let network: Awaited<ReturnType<typeof serveHttp>>;
let cartUnavailable = false;

beforeEach(async () => {
  cartUnavailable = false;
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/ontos/checkout" && request.method === "GET") {
      return Response.json({ shippingMethods: [] });
    }
    if (path === "/api/ontos/account" && request.method === "GET") {
      return Response.json({ account: null });
    }
    if (path === "/api/ontos/cart" && request.method === "POST") {
      if (cartUnavailable) {
        return Response.json({ error: "down" }, { status: 503 });
      }
      const { cart } = await request.json();
      return Response.json({ canCheckout: true, cart, issues: [], priceChanged: false });
    }
    return new Response("Unknown endpoint", { status: 404 });
  });
  browserAt(network.origin);
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.localStorage.setItem(
    "akros-demo-cart-v3",
    JSON.stringify({ lines: [cartLine], version: 3 }),
  );
});

afterEach(async () => {
  cleanup();
  toaster.remove();
  await network.idle();
  await network.close();
});

describe("market copy outside the product cards", () => {
  it("shows the English category filters and its invalid range warning", () => {
    render(
      <MarketProvider market={enMarket}>
        <CategoryFilters
          count={0}
          filters={parseCategoryFilters({ max: "10", min: "20" })}
          pathname="/kategorie/vrut"
        />
      </MarketProvider>,
    );

    expect(screen.getByLabelText("Name or SKU")).not.toBeNull();
    expect(screen.getByText(/Products found/u)).not.toBeNull();
    expect(screen.getByText("Clear filters")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Filter" })).not.toBeNull();
    expect(screen.getByRole("alert").textContent).toContain(
      "The minimum price must not be higher than the maximum price.",
    );
  });

  it("names the starter carts in the market's language", async () => {
    render(
      <MarketProvider market={skMarket}>
        <CartProvider storage={window.localStorage}>
          <span />
        </CartProvider>
      </MarketProvider>,
    );

    await waitFor(() => {
      const stored = JSON.parse(window.localStorage.getItem("akros-demo-carts-v1") ?? "{}");
      expect((stored.carts ?? []).map((cart: { name: string }) => cart.name)).toEqual([
        "Predvolený košík",
        "Komisný košík",
      ]);
    });
  });

  it("shows the English product actions", () => {
    browserAt(`${network.origin}/en/produkt/hex-bolt`);
    render(
      <NextRouter>
        <MarketProvider market={enMarket}>
          <ProductDetailActions
            productId="product-hex-bolt"
            productName="DIN 933/A2"
            productSlug="hex-bolt"
            showVariantFavorites
          />
          <FavoriteButton
            productId="product-hex-bolt"
            productName="DIN 933/A2"
            productSlug="hex-bolt"
            variantId={null}
          />
        </MarketProvider>
      </NextRouter>,
    );

    expect(screen.getByRole("button", { name: "Ask about the product" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Watch product" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Share" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Print" })).not.toBeNull();
    expect(
      screen.getByRole("button", { name: "Choose favourite variants: DIN 933/A2, 0 saved" }),
    ).not.toBeNull();
    expect(screen.getByRole("button", { name: "Save DIN 933/A2 to favourites" })).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save DIN 933/A2 to favourites" }));
    expect(
      screen.getByRole("button", { name: "Remove DIN 933/A2 from favourites" }),
    ).not.toBeNull();
    expect(
      screen.getByRole("button", { name: "Choose favourite variants: DIN 933/A2, 1 saved" }),
    ).not.toBeNull();
  });

  it("shows the Slovak delivery details step and its validation", async () => {
    browserAt(`${network.origin}/sk/kosik/dodaci-udaje`);
    render(
      <NextRouter>
        <MarketProvider market={skMarket}>
          <CartProvider storage={window.localStorage}>
            <CheckoutProvider storage={window.sessionStorage}>
              <AddressStep />
            </CheckoutProvider>
          </CartProvider>
        </MarketProvider>
      </NextRouter>,
    );

    expect(screen.getByRole("heading", { name: "Dodacie údaje" })).not.toBeNull();
    expect(screen.getByText("Fakturačná adresa")).not.toBeNull();
    expect(screen.getByLabelText(/Priezvisko/u)).not.toBeNull();
    expect(screen.getByRole("button", { name: "Súhrn objednávky" })).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Súhrn objednávky" }));
    await waitFor(() => expect(screen.getByText("Zadajte platný e-mail.")).not.toBeNull());
    expect(screen.getAllByText("Vyplňte toto pole.").length).toBeGreaterThan(0);
    expect(screen.queryByText("Zadejte platný e-mail.")).toBeNull();
    expect(screen.queryByText("Fakturační adresa")).toBeNull();
    await waitFor(() => {
      expect(network.requests.map((request) => new URL(request.url).pathname)).toEqual(
        expect.arrayContaining(["/api/ontos/checkout", "/api/ontos/account"]),
      );
    });
    await act(async () => await network.idle());
  });

  it("words the price-unavailable reason code in Slovak and English, Czech unchanged", () => {
    render(
      <MarketProvider market={skMarket}>
        <CartProvider storage={window.localStorage}>
          <ProductPurchaseForm product={product} variants={priced("currency:CZK")} />
        </CartProvider>
      </MarketProvider>,
    );
    expect(
      screen.getByText("Cena je v nepodporovanej mene (CZK); e-shop predáva len v €."),
    ).not.toBeNull();
    expect(screen.queryByText(/nepodporované měně/u)).toBeNull();
    cleanup();

    render(
      <MarketProvider market={enMarket}>
        <CartProvider storage={window.localStorage}>
          <ProductPurchaseForm product={product} variants={priced("zero-price")} />
        </CartProvider>
      </MarketProvider>,
    );
    expect(
      screen.getByText("The price in OntOS is zero, so this item cannot be ordered."),
    ).not.toBeNull();
    expect(screen.queryByText(/nulová/u)).toBeNull();

    expect(priceUnavailableText("currency:EUR", cs, CZK_MONEY)).toBe(
      "Cena je v nepodporované měně (EUR); e-shop prodává jen v Kč.",
    );
    expect(priceUnavailableText("missing-price", cs)).toBe("OntOS pro tuto položku nevrátil cenu.");
  });

  it("shows the cart toasts and add failures in the market's language", async () => {
    const item = { ...cartLine, name: "Washer", productId: "product-washer", slug: "washer" };
    const renderAdd = (localeMarket: ClientMarket) =>
      render(
        <MarketProvider market={localeMarket}>
          <CartProvider storage={window.localStorage}>
            <AddToCartButton item={item} quantity={3} />
            <CartNotifications />
          </CartProvider>
        </MarketProvider>,
      );
    renderAdd(enMarket);
    fireEvent.click(await screen.findByRole("button", { name: /Washer/u }));
    expect(await screen.findByText("Added to cart")).not.toBeNull();
    expect(screen.getByText("Added 3 ks.")).not.toBeNull();
    expect(screen.getByRole("link", { name: "View cart" })).not.toBeNull();
    expect(screen.queryByText("Přidáno do košíku")).toBeNull();
    cleanup();
    toaster.remove();

    cartUnavailable = true;
    renderAdd(skMarket);
    fireEvent.click(await screen.findByRole("button", { name: /Washer/u }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Cenu a skladovú dostupnosť teraz nemožno overiť v OntOS. Tovar nebol pridaný.",
    );
  });
});
