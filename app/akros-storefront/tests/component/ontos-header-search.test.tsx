import { setTimeout as delay } from "node:timers/promises";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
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

  it("shows a signed-in customer's hits at once without an amount and asks once for the prices", async () => {
    const shop = suggestion("p1", "Vrut z katalogu", "/produkt/vrut");
    const asked: unknown[] = [];
    const own = Promise.withResolvers<null>();
    network = await serveHttp(async (request) => {
      if (new URL(request.url).pathname !== "/api/ontos/search") {
        return Response.json({ account: null, state: "anonymous" });
      }
      const body: unknown = await request.json();
      asked.push(body);
      if (asked.length === 1) {
        return Response.json({
          items: [{ ...shop, priceMinor: 0, priceWithheld: true }],
          pricesPending: true,
          total: 1,
        });
      }
      await own.promise;
      return Response.json({
        items: [{ ...shop, priceMinor: 500 }],
        pricesPending: true,
        total: 1,
      });
    });
    browserAt(`${network.origin}/cs`);
    const user = userEvent.setup();
    renderHeader();
    await user.click(screen.getByRole("combobox"));
    await user.paste("vrut");
    const option = await screen.findByRole("option");
    expect(option.textContent).toContain("Vrut z katalogu");
    expect(option.textContent).toContain("Načítám vaši cenu…");
    expect(option.textContent).not.toMatch(/Kč|Cena/u);
    own.resolve(null);
    await waitFor(() => expect(screen.getByRole("option").textContent).toMatch(/5,00\sKč/u));
    await network.idle();
    expect(asked).toEqual([{ q: "vrut" }, { prices: true, q: "vrut" }]);
  });

  it("keeps the hits when the prices cannot be read, and never repeats a failed search by itself", async () => {
    let asks = 0;
    network = await serveHttp((request) => {
      if (new URL(request.url).pathname !== "/api/ontos/search") {
        return Response.json({ account: null, state: "anonymous" });
      }
      asks += 1;
      return asks === 1
        ? Response.json({
            items: [
              {
                ...suggestion("p1", "Vrut z katalogu", "/produkt/vrut"),
                priceMinor: 0,
                priceWithheld: true,
              },
            ],
            pricesPending: true,
            total: 1,
          })
        : Response.json({ message: "Výpadek" }, { status: 503 });
    });
    browserAt(`${network.origin}/cs`);
    const user = userEvent.setup();
    renderHeader();
    const input = screen.getByRole("combobox");
    await user.click(input);
    await user.paste("vrut");
    await waitFor(() => expect(asks).toBe(2));
    await network.idle();
    await waitFor(() =>
      expect(screen.getByRole("option").textContent).toContain("Cena není dostupná"),
    );
    expect(screen.getByRole("option").textContent).not.toMatch(/Načítám|Kč/u);
    expect(screen.queryByText("Vyhledávání se nepodařilo.")).toBeNull();
    await user.paste("y");
    expect(await screen.findByText("Vyhledávání se nepodařilo.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Zkusit znovu" })).toBeTruthy();
    await act(async () => await delay(700));
    expect(asks).toBe(3);
  });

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
      expect(within(option).getByRole("note").textContent).toBe("Cena není dostupná");
      expect(option.textContent).not.toContain("Kč");
    }
  });
});
