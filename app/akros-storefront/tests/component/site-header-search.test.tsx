import { testMoney } from "../support/market-fixture";
import { settleBrowser } from "../support/browser";
// Run Next's own browser initialization before hydrating its router.
import "next/dist/client/app-bootstrap";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";

import type { ReactNode } from "react";
import { NextRouter } from "../support/router";
import type { restore } from "next/dist/client/components/navigator";
import { renderStorefront } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";

import { SiteHeader } from "@/components/site-header";
import { akros } from "@/brand/akros";
import { CartProvider } from "@/features/cart/cart-provider";
import { cs } from "@/i18n/cs";
import { formatPrice } from "@/lib/format";
import type {
  RemoteCategorySuggestion,
  RemoteSearchResponse,
  RemoteSearchSuggestion,
} from "@/ontos/search-suggestions";

let network: Awaited<ReturnType<typeof serveHttp>>;
let response: RemoteSearchResponse;
let hydrated = false;

const render = (ui: ReactNode) => {
  const result = renderStorefront(<NextRouter>{ui}</NextRouter>);
  hydrated = true;
  return result;
};

const expectNavigation = async (href: string | null) => {
  if (href === null) {
    throw new Error("Navigation target is missing");
  }
  const expected = new URL(href, network.origin);
  // Native Next may canonicalize a query space as + rather than %20. Keep the exact
  // path, decoded ordered query pairs and fragment, not the incidental URL spelling.
  await waitFor(() => {
    const actual = new URL(window.location.href);
    expect([actual.pathname, [...actual.searchParams], actual.hash]).toEqual([
      expected.pathname,
      [...expected.searchParams],
      expected.hash,
    ]);
  });
  await settleBrowser();
  const navigations = network.requests.filter((request) => request.method === "GET");
  expect(
    navigations.map((request) => {
      const url = new URL(request.url);
      url.searchParams.delete("_rsc");
      // HTTP omits fragments; the browser URL assertion above keeps that coverage.
      return [url.pathname, [...url.searchParams]];
    }),
  ).toContainEqual([expected.pathname, [...expected.searchParams]]);
};

const expectSingleNavigation = async (href: string | null) => {
  await expectNavigation(href);
  // The header reads who is signed in on every page; that read is not a navigation.
  expect(
    network.requests.filter(
      (request) =>
        request.method === "GET" && new URL(request.url).pathname !== "/api/ontos/account",
    ),
  ).toHaveLength(1);
};

const expectInactiveNavigation = (name: string) => {
  const navigation = within(screen.getByRole("navigation", { name }));
  expect(navigation.queryByRole("link", { name: "Domů" })).toBeNull();
  expect(navigation.getAllByRole("link").some((link) => link.hasAttribute("aria-current"))).toBe(
    false,
  );
  expect(navigation.getByRole("link", { name: "Blog" }).hasAttribute("aria-current")).toBe(false);
};

const expectActiveBlogNavigation = (name: string) => {
  const navigation = within(screen.getByRole("navigation", { name }));
  expect(navigation.getByRole("link", { name: "Blog" }).getAttribute("aria-current")).toBe("page");
  expect(
    navigation.getByRole("link", { name: "Obchodní podmínky" }).hasAttribute("aria-current"),
  ).toBe(false);
};

interface HistoryEntry {
  state?: Parameters<typeof restore>[1];
}
const initialHistoryEntry: HistoryEntry = {};
const restoreRoute = async (path: string) => {
  // Load the navigator only after Next's router has initialized its action queue.
  const navigator = await import("next/dist/client/components/navigator");
  act(() => navigator.restore(new URL(path, network.origin), initialHistoryEntry.state));
};
const parseSearchRequest = Schema.decodeUnknownSync(Schema.Struct({ q: Schema.String }));

const product: RemoteSearchSuggestion = {
  currency: "CZK",
  hasVariants: false,
  imageSrc: "/akros/products/product-02.jpg",
  name: "Řetěz DIN 766",
  priceIsFrom: true,
  priceMinor: 12_100,
  productId: "p1",
  slug: "retez-din-766",
  stockLabel: "Skladem",
  stockTone: "in-stock",
};
const retezy: RemoteCategorySuggestion = {
  id: "c-retezy",
  name: "Řetězy",
  slug: "retezy",
  trail: "Nerezový spojovací materiál",
};
const vruty: RemoteCategorySuggestion = {
  id: "c-vruty",
  name: "Vruty",
  slug: "vruty",
  trail: "Nerezový spojovací materiál",
};
const respondWith = (body: RemoteSearchResponse) => {
  response = body;
};

describe("SiteHeader search", () => {
  afterEach(async () => {
    cleanup();
    await network.close();
  });

  beforeEach(async () => {
    respondWith({ categories: [], items: [], total: 0 });
    // An HTML destination exercises Next's native document-navigation path.
    network = await serveHttp((request) =>
      new URL(request.url).pathname === "/api/ontos/search"
        ? Response.json(response)
        : new Response("<!doctype html><title>Storefront destination</title>", {
            headers: { "content-type": "text/html" },
          }),
    );
    browserAt(`${network.origin}/cs`);
    if (hydrated) {
      await restoreRoute("/cs");
    }
  });

  it("shows BFF suggestions after two characters and closes them with Escape", async () => {
    respondWith({
      categories: [retezy],
      items: [product],
      total: 9,
    });
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );
    const input = screen.getByRole("combobox", { name: "Vyhledat v katalogu" });

    await user.type(input, "r");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.type(input, "etez");
    await waitFor(() =>
      expect(
        within(screen.getByRole("group", { name: "Kategorie" }))
          .getByRole("option", { name: /Řetězy/u })
          .getAttribute("href"),
      ).toBe("/cs/kategorie/retezy"),
    );
    expect(
      within(screen.getByRole("group", { name: "Produkty" })).getAllByRole("option"),
    ).toHaveLength(1);
    const allResults = screen.getByRole("link", { name: /Zobrazit všechny produkty/u });
    expect(allResults.getAttribute("href")).toBe("/cs/vyhledavani?q=retez");
    await settleBrowser();
    const queries = await Promise.all(
      network.requests
        .filter((request) => new URL(request.url).pathname === "/api/ontos/search")
        .map(async (request) => {
          const body = await request.json();
          const { q } = parseSearchRequest(body);
          return q;
        }),
    );
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.every((query) => query.length >= 2)).toBe(true);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input.getAttribute("value")).toBe("retez");
  });

  it("opens a highlighted product with Enter without also submitting the search", async () => {
    respondWith({ categories: [], items: [product], total: 1 });
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );
    await user.type(screen.getByRole("combobox", { name: "Vyhledat v katalogu" }), "DIN 766");
    const option = await screen.findByRole("option", { name: /Řetěz DIN 766/u });
    expect(option.getAttribute("href")).toBe("/cs/produkt/retez-din-766");

    await user.keyboard("{ArrowDown}{Enter}");
    await expectSingleNavigation("/cs/produkt/retez-din-766");
  });

  it("lists BFF categories before products and navigates to a category with Enter", async () => {
    respondWith({ categories: [vruty, retezy], items: [product], total: 1 });
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );
    await user.type(screen.getByRole("combobox", { name: "Vyhledat v katalogu" }), "vruty");
    const categories = await waitFor(() =>
      within(screen.getByRole("group", { name: "Kategorie" })).getAllByRole("option"),
    );
    expect(categories).toHaveLength(2);
    expect(categories[0].getAttribute("href")).toBe("/cs/kategorie/vruty");
    expect(categories[0].textContent).toContain("Nerezový spojovací materiál");
    await user.keyboard("{ArrowDown}{Enter}");
    await expectSingleNavigation("/cs/kategorie/vruty");
  });

  it("submits an unmatched query with Enter and displays the empty state", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );
    await user.click(screen.getByRole("combobox", { name: "Vyhledat v katalogu" }));
    await user.paste("nenalezenyproduktxyz");
    await waitFor(() =>
      expect(screen.getByText(/nenašli žádné produkty/u).getAttribute("role")).toBe("status"),
    );

    await user.keyboard("{Enter}");
    await expectSingleNavigation("/cs/vyhledavani?q=nenalezenyproduktxyz");
  });

  it("opens a variant group with its variant table filtered by the query", async () => {
    respondWith({ categories: [], items: [{ ...product, hasVariants: true }], total: 1 });
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );
    await user.click(screen.getByRole("combobox", { name: "Vyhledat v katalogu" }));
    await user.paste("766-A4-8");
    const option = await screen.findByRole("option", { name: /Řetěz DIN 766/u });
    expect(option.getAttribute("href")).toBe(
      `/cs/produkt/retez-din-766?${new URLSearchParams({ variant: "766-A4-8" })}#product-variants`,
    );
    await user.click(option);
    await expectSingleNavigation(option.getAttribute("href"));
  });

  it("routes an exact SKU hit to the exact variant with its own price", async () => {
    respondWith({
      categories: [],
      items: [
        {
          ...product,
          hasVariants: true,
          path: "/produkt/retez-din-766?variantIds=item-9025#product-variants",
          priceIsFrom: false,
          priceMinor: 254,
          stockLabel: "Skladem 6 ks, prodej po 10 ks",
          stockTone: "out-of-stock",
          variantLabel: "8 x 1000 mm",
          variantSku: "766A48",
        },
      ],
      total: 1,
    });
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );
    await user.click(screen.getByRole("combobox", { name: "Vyhledat v katalogu" }));
    await user.paste("766A48");
    const option = await screen.findByRole("option", { name: /Řetěz DIN 766 – 8 x 1000 mm/u });
    expect(option.getAttribute("href")).toBe(
      "/cs/produkt/retez-din-766?variantIds=item-9025#product-variants",
    );
    expect(
      within(option).getByText(formatPrice(254, testMoney).replaceAll(/\s/gu, " ")),
    ).toBeTruthy();
    expect(within(option).queryByText("Cena dle varianty")).toBeNull();
    // The exact variant's stock by the shop's one rule: held below one package, not sold.
    expect(within(option).getByText("Skladem 6 ks, prodej po 10 ks").dataset.stock).toBe(
      "out-of-stock",
    );
    await user.click(option);
    await expectNavigation(option.getAttribute("href"));
  });

  it("shows the lower-bound price in group suggestions", async () => {
    respondWith({
      categories: [],
      items: [{ ...product, hasVariants: true, priceIsFrom: true }],
      total: 1,
    });
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );
    await user.click(screen.getByRole("combobox", { name: "Vyhledat v katalogu" }));
    await user.paste("DIN 766");
    const option = await screen.findByRole("option", { name: /Řetěz DIN 766/u });
    expect(within(option).getByText(/^od /u)).toBeTruthy();
    expect(within(option).queryByText("Cena dle varianty")).toBeNull();
  });

  it("submits a trimmed query through an accessible icon button", async () => {
    const user = userEvent.setup();

    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );

    const submit = screen.getByRole("button", { name: "Hledat" });
    expect(submit.textContent).toBe("");

    const input = screen.getByRole("combobox", { name: "Vyhledat v katalogu" });
    await user.click(input);
    await user.paste("  M8 A4  ");
    await waitFor(() => expect(input.getAttribute("value")).toBe("  M8 A4  "));
    await waitFor(() =>
      expect(screen.getByText(/nenašli žádné produkty/u).getAttribute("role")).toBe("status"),
    );
    await user.click(submit);

    await expectSingleNavigation("/cs/vyhledavani?q=M8%20A4");
  });

  it("marks only the active information page and keeps home on the logo", async () => {
    const user = userEvent.setup();
    const rendered = render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );

    expect(
      screen.getByRole("link", { name: cs.footer.homeLinkLabel(akros.name) }).getAttribute("href"),
    ).toBe("/cs");

    expectInactiveNavigation("Pomocná navigace");
    await user.click(screen.getByRole("button", { name: "Otevřít navigaci" }));
    expectInactiveNavigation("Mobilní navigace");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await restoreRoute("/cs/blog");
    rendered.rerender(
      <NextRouter>
        <CartProvider storage={null}>
          <SiteHeader />
        </CartProvider>
      </NextRouter>,
    );

    expectActiveBlogNavigation("Pomocná navigace");
    await user.click(screen.getByRole("button", { name: "Otevřít navigaci" }));
    expectActiveBlogNavigation("Mobilní navigace");
  });

  it("links to sign-in with a decorative lock icon", () => {
    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );

    const login = screen.getByRole("link", { name: "Přihlášení" });
    expect(login.getAttribute("href")).toBe("/cs/prihlaseni");
    expect(Object.hasOwn(login.dataset, "sfHeaderLogin")).toBe(true);
    const lock = login.querySelector(String.raw`.icon-\[mdi--lock\]`);
    expect(lock?.getAttribute("aria-hidden")).toBe("true");
  });

  it("exposes account and favorites as accessible icon links", () => {
    render(
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>,
    );

    expect(screen.getByRole("link", { name: "Můj účet" }).getAttribute("href")).toBe(
      "/cs/muj-ucet",
    );
    expect(screen.getByRole("link", { name: "Oblíbené" }).getAttribute("href")).toBe(
      "/cs/oblibene",
    );
  });
});
