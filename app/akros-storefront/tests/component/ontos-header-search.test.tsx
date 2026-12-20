import assert from "node:assert/strict";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "@rstest/core";

import { publicAppRouterInstance } from "next/dist/client/components/app-router-instance";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";

import { browserAt, serveHttp } from "../support/http";
import { renderStorefront } from "../support/storefront";

import { SiteHeader } from "@/components/site-header";
import { CartProvider } from "@/features/cart/cart-provider";

let network: Awaited<ReturnType<typeof serveHttp>> | null = null;

const renderHeader = () =>
  renderStorefront(
    <AppRouterContext.Provider value={publicAppRouterInstance}>
      <PathnameContext.Provider value="/cs">
        <CartProvider storage={null}>
          <SiteHeader />
        </CartProvider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>,
  );

const suggestion = (productId: string, name: string, path: string) => ({
  currency: "CZK",
  hasVariants: false,
  imageSrc: "/akros/products/product-02.jpg",
  name,
  path,
  priceIsFrom: false,
  priceMinor: 733,
  productId,
  slug: productId,
  stockLabel: "Skladem",
  stockTone: "in-stock",
});

describe("SiteHeader search through the OntOS BFF", () => {
  afterEach(async () => {
    cleanup();
    if (network) {
      await network.idle();
      await network.close();
      network = null;
    }
  });

  it("shows product suggestions from the OntOS search BFF and its total", async () => {
    network = await serveHttp(() =>
      Response.json({
        items: [
          {
            currency: "CZK",
            hasVariants: false,
            imageSrc: "/akros/products/product-02.jpg",
            name: "Šroub z OntOS",
            priceIsFrom: true,
            priceMinor: 12_100,
            productId: "p1",
            slug: "sroub-z-ontos",
          },
        ],
        total: 37,
      }),
    );
    browserAt(`${network.origin}/cs`);
    const user = userEvent.setup();
    renderHeader();
    await user.type(screen.getByRole("combobox", { name: "Vyhledat v katalogu" }), "šroub");
    await waitFor(() =>
      expect(
        within(screen.getByRole("group", { name: "Produkty" }))
          .getByRole("option", { name: /Šroub z OntOS/u })
          .getAttribute("href"),
      ).toBe("/cs/produkt/sroub-z-ontos"),
    );
    expect(screen.getByRole("link", { name: "Zobrazit všechny produkty (37)" })).toBeDefined();
    await network.idle();
    const request = network.requests.at(-1);
    assert.ok(request, "No search request reached the HTTP server");
    expect(new URL(request.url).pathname).toBe("/api/ontos/search");
    expect(request.method).toBe("POST");
    expect(await request.json()).toEqual({ q: "šroub" });
  });

  it("shows a partial answer at once and fills in its missing part when it asks again", async () => {
    const erp = suggestion("e1", "Vrut z ERP", "/novinky-z-erp/e1");
    const shop = suggestion("p1", "Vrut z katalogu", "/produkt/vrut");
    let asks = 0;
    network = await serveHttp((request) => {
      // Only the search asks count; the header's signed-in check is not one.
      if (new URL(request.url).pathname !== "/api/ontos/search") {
        return Response.json({ account: null, state: "anonymous" });
      }
      asks += 1;
      return Response.json(
        asks === 1 ? { items: [erp], partial: true, total: 1 } : { items: [erp, shop], total: 2 },
      );
    });
    browserAt(`${network.origin}/cs`);
    const user = userEvent.setup();
    renderHeader();
    await user.type(screen.getByRole("combobox", { name: "Vyhledat v katalogu" }), "vrut");
    await waitFor(() =>
      expect(
        within(screen.getByRole("group", { name: "Produkty" })).getByRole("option", {
          name: /Vrut z ERP/u,
        }),
      ).toBeDefined(),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("group", { name: "Produkty" })).getAllByRole("option"),
      ).toHaveLength(2),
    );
    expect(screen.getByRole("link", { name: "Zobrazit všechny produkty (2)" })).toBeDefined();
    expect(asks).toBe(2);
  });

  it("never reports „nothing found“ for an answer that stays partial", async () => {
    let asks = 0;
    network = await serveHttp((request) => {
      if (new URL(request.url).pathname !== "/api/ontos/search") {
        return Response.json({ account: null, state: "anonymous" });
      }
      asks += 1;
      return Response.json({ categories: [], items: [], partial: true, total: 0 });
    });
    browserAt(`${network.origin}/cs`);
    const user = userEvent.setup();
    renderHeader();
    await user.type(
      screen.getByRole("combobox", { name: "Vyhledat v katalogu" }),
      "10093300050040",
    );
    expect(await screen.findByText("Hledám v katalogu OntOS…")).toBeDefined();
    expect(
      await screen.findByText("Vyhledávání v OntOS je teď nedostupné.", undefined, {
        timeout: 8000,
      }),
    ).toBeDefined();
    expect(screen.queryByText(/nenašli žádné produkty/u)).toBeNull();
    expect(asks).toBe(9);
  }, 12_000);

  it("shows „Cena není dostupná“ instead of 0,00 Kč for a zero or foreign-currency suggestion", async () => {
    network = await serveHttp(() =>
      Response.json({
        items: [
          {
            currency: "CZK",
            hasVariants: false,
            imageSrc: "/akros/products/product-02.jpg",
            name: "Šroub bez ceny",
            priceIsFrom: false,
            priceMinor: 0,
            productId: "p0",
            slug: "sroub-bez-ceny",
          },
          {
            currency: "EUR",
            hasVariants: false,
            imageSrc: "/akros/products/product-02.jpg",
            name: "Šroub v eurech",
            priceIsFrom: false,
            priceMinor: 500,
            productId: "p1",
            slug: "sroub-v-eurech",
          },
        ],
        total: 2,
      }),
    );
    browserAt(`${network.origin}/cs`);
    const user = userEvent.setup();
    renderHeader();
    await user.type(screen.getByRole("combobox", { name: "Vyhledat v katalogu" }), "šroub");
    const products = await waitFor(() => {
      const group = screen.getByRole("group", { name: "Produkty" });
      expect(within(group).getAllByRole("option")).toHaveLength(2);
      return group;
    });
    const zero = within(products).getByRole("option", { name: /Šroub bez ceny/u });
    const euro = within(products).getByRole("option", { name: /Šroub v eurech/u });
    for (const option of [zero, euro]) {
      expect(option.textContent).toContain("Cena není dostupná");
      expect(option.textContent).not.toMatch(/0,00|€|Kč/u);
    }
    expect(
      euro.querySelector("[data-sf-search-price-unavailable]")?.getAttribute("aria-label"),
    ).toBe("Cena je v nepodporované měně (EUR); e-shop prodává jen v Kč.");
  });
});
