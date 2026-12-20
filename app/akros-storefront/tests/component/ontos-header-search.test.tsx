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
    await user.type(screen.getByRole("combobox"), "šroub");
    await waitFor(() =>
      expect(screen.getByRole("option").getAttribute("href")).toBe("/cs/produkt/sroub-z-ontos"),
    );
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toContain(
      `/cs/vyhledavani?${new URLSearchParams({ q: "šroub" })}`,
    );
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
    await user.type(screen.getByRole("combobox"), "vrut");
    const firstOption = await screen.findByRole("option");
    expect(firstOption.getAttribute("href")).toBe("/cs/novinky-z-erp/e1");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toContain(
      `/cs/vyhledavani?${new URLSearchParams({ q: "vrut" })}`,
    );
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
    await user.type(screen.getByRole("combobox"), "10093300050040");
    await waitFor(() => expect(asks).toBe(9), { timeout: 8000 });
    await waitFor(() => expect(document.querySelector("[data-sf-search-error]")).not.toBeNull());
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
    await user.type(screen.getByRole("combobox"), "šroub");
    const products = await waitFor(() => {
      const group = screen.getByRole("group");
      expect(within(group).getAllByRole("option")).toHaveLength(2);
      return group;
    });
    for (const option of within(products).getAllByRole("option")) {
      expect(within(option).getByRole("note")).toBeTruthy();
    }
  });
});
