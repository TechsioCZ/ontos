import assert from "node:assert/strict";

import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { renderToStaticMarkup } from "react-dom/server";

import { testMarket } from "../support/market-fixture";
import { MarketProvider } from "@/ontos/market-context";
import { CategoryGrid } from "@/components/category-grid";
import { ProductGrid } from "@/components/product-grid";
import { favoritesStorageKey } from "@/features/favorites/favorite-references";
import { fixtureCatalog, fixtureCategories } from "../support/catalog-fixture";
import { renderStorefront as render, StorefrontProviders } from "../support/storefront";

const { getProducts, toProductSummary } = fixtureCatalog;
const item = {
  ...toProductSummary(getProducts()[0]),
  hasVariants: true,
  isAction: false,
  isNew: false,
  isRecommended: false,
  isSale: false,
  priceIsFrom: false,
  priceMinor: 254,
};

describe("ProductGrid", () => {
  beforeEach(() => localStorage.removeItem(favoritesStorageKey));
  afterEach(() => {
    cleanup();
    localStorage.removeItem(favoritesStorageKey);
  });

  it("renders visible product images before hydration and lazily loads after the first four", () => {
    const products = Array.from({ length: 5 }, (_, index) => ({
      ...item,
      id: `image-${index}`,
      imageAlt: `Rod ${index}`,
      imageSrc: "/akros/products/product-02.jpg",
    }));
    const html = renderToStaticMarkup(
      <StorefrontProviders>
        <ProductGrid action="detail" columns="featured" products={products} />
      </StorefrontProviders>,
    );
    const page = new DOMParser().parseFromString(html, "text/html");
    const images = page.querySelectorAll("article img");
    expect(images).toHaveLength(5);
    for (const [index, image] of images.entries()) {
      expect(image.getAttribute("srcset")).toContain("/_next/image?");
      expect(image.getAttribute("sizes")).toContain("234px");
      expect(image.getAttribute("alt")).toBe(products[index].imageAlt);
      expect(image.getAttribute("loading")).toBe(index < 4 ? "eager" : "lazy");
      expect(image.closest('.opacity-0, [data-image-state="loading"]')).toBeNull();
    }
  });

  it("leaves the photos of a grid below the first view to scrolling", () => {
    const products = Array.from({ length: 5 }, (_, index) => ({ ...item, id: `below-${index}` }));
    const html = renderToStaticMarkup(
      <StorefrontProviders>
        <ProductGrid belowFold products={products} />
        <ProductGrid action="detail" columns="related" products={products} />
      </StorefrontProviders>,
    );
    const page = new DOMParser().parseFromString(html, "text/html");
    const loading = Array.from(page.querySelectorAll("article img"), (image) =>
      image.getAttribute("loading"),
    );
    expect(loading).toEqual(Array.from({ length: 10 }, () => "lazy"));
    expect(page.querySelectorAll('article img[fetchpriority="low"]')).toHaveLength(10);
  });

  it("loads just the first row of category photos eagerly", () => {
    const categories = Array.from({ length: 6 }, (_, index) => ({
      ...fixtureCategories[0],
      id: `category-${index}`,
      imageSrc: "/akros/categories/category-01.jpg",
      slug: `category-${index}`,
    }));
    const html = renderToStaticMarkup(
      <StorefrontProviders>
        <CategoryGrid categories={categories} />
      </StorefrontProviders>,
    );
    const page = new DOMParser().parseFromString(html, "text/html");
    const images = Array.from(page.querySelectorAll(".sf-category-card img"), (image) => [
      image.getAttribute("loading"),
      image.getAttribute("fetchpriority"),
    ]);
    expect(images).toEqual([
      ["eager", null],
      ["eager", null],
      ["eager", null],
      ["eager", null],
      ["lazy", null],
      ["lazy", null],
    ]);
  });

  it.each([true, false])(
    "keeps protected photos out of the public image cache (business: %s)",
    (business) => {
      const imageSrc = "/obrazky/product-123/0192f3a0-0000-7000-8000-000000000001";
      render(
        <MarketProvider market={{ ...testMarket, brand: "akros", business }}>
          <ProductGrid products={[{ ...item, imageSrc }]} />
        </MarketProvider>,
      );
      const img = screen.getByRole("article").querySelector("img");
      expect(img?.hasAttribute("srcset")).toBe(!business);
      expect(img?.getAttribute("src")).toContain(
        business ? imageSrc : encodeURIComponent(imageSrc),
      );
    },
  );

  it.each([true, false])(
    "shows the AKROS listing net first only in B2B (%s) and omits the amount for backorders",
    (business) => {
      const available = {
        ...item,
        priceExcludingVatMinor: 10_000,
        priceIsFrom: true,
        priceMinor: 12_100,
        stock: { kind: "variants", status: "in-stock" },
      } as const;
      const unavailable = {
        ...available,
        id: "backordered",
        stock: { kind: "variants", status: "out-of-stock" },
      } as const;
      render(
        <MarketProvider market={{ ...testMarket, brand: "akros", business }}>
          <ProductGrid action="detail" products={[available, unavailable]} />
        </MarketProvider>,
      );
      const [priced, backordered] = screen.getAllByRole("article");
      const price = priced.textContent?.replaceAll(/\s+/gu, " ");
      expect(price).toMatch(
        business
          ? /od 100,00 Kč bez DPH.*121,00 Kč s DPH/iu
          : /od 121,00 Kč s DPH.*100,00 Kč bez DPH/iu,
      );
      expect(price).not.toMatch(/DPH\s*\//u);
      expect(within(backordered).getByText("Na objednání")).toBeTruthy();
      expect(backordered.textContent).not.toContain("Kč");
    },
  );

  it.each([true, false])(
    "shows the unit on both AKROS prices but the exact stock only in B2B (%s)",
    (business) => {
      const available = {
        ...item,
        priceExcludingVatMinor: 10_000,
        priceMinor: 12_100,
        stock: {
          kind: "quantity",
          minimumQuantity: 10,
          status: "in-stock",
          stockCount: 284,
          unit: "m",
        },
      } as const;
      render(
        <MarketProvider market={{ ...testMarket, brand: "akros", business }}>
          <ProductGrid action="detail" products={[available]} />
        </MarketProvider>,
      );
      const card = screen.getByRole("article");
      expect(within(card).getByText("121,00 Kč s DPH / m")).toBeTruthy();
      expect(within(card).getByText("100,00 Kč bez DPH / m")).toBeTruthy();
      if (business) {
        expect(card.textContent).toContain("Skladem 284 m");
      } else {
        expect(card.textContent).toContain("Skladem");
        expect(card.textContent).not.toContain("284");
      }
    },
  );

  it("keeps labels on the right products and gives clearance priority over a promotion", () => {
    render(
      <ProductGrid
        action="detail"
        products={[
          { ...item, id: "new", isNew: true },
          { ...item, id: "promo", isAction: true },
          { ...item, id: "recommended", isRecommended: true },
          { ...item, id: "sale", isAction: true, isRecommended: true, isSale: true, slug: "sale" },
        ]}
      />,
    );
    const [fresh, promotion, recommended, clearance] = screen.getAllByRole("article");
    expect(within(fresh).getByText("Novinka")).toBeTruthy();
    expect(within(promotion).getByText("Akce")).toBeTruthy();
    expect(within(recommended).getByText("Doporučujeme")).toBeTruthy();
    expect(within(clearance).getByText("Doporučujeme")).toBeTruthy();
    expect(screen.getAllByText("Doporučujeme")).toHaveLength(2);
    expect(screen.getAllByText("Akce")).toHaveLength(1);
    const badge = within(clearance).getByText("Doprodej");
    expect(badge.closest("[title]")?.getAttribute("title")).toMatch(/Doprodej vybraných variant/u);
    expect(badge.closest("a")?.getAttribute("href")).toBe("/cs/produkt/sale");
  });

  it("compares only a reduced concrete price with a valid original amount", () => {
    const invalid = [254, 253, 0, Number.NaN, Number.POSITIVE_INFINITY].map(
      (originalPriceMinor, index) => ({
        ...item,
        id: `invalid-${index}`,
        originalPriceMinor,
      }),
    );
    render(
      <ProductGrid
        action="detail"
        products={[
          { ...item, originalPriceMinor: 330 },
          { ...item, id: "group", originalPriceMinor: 330, priceIsFrom: true },
          ...invalid,
        ]}
      />,
    );
    const [reduced, group, ...regular] = screen.getAllByRole("article");
    expect(within(reduced).getByText("2,54 Kč")).toBeTruthy();
    expect(within(reduced).getByText("-23%")).toBeTruthy();
    expect(within(reduced).getByText("Původní cena:").closest("del")?.textContent).toMatch(
      /3,30\sKč/u,
    );
    expect(within(group).getByText(/od 2,54 Kč/iu)).toBeTruthy();
    for (const card of [group, ...regular]) {
      expect(card.textContent).not.toMatch(/Původní cena|%/u);
    }
  });

  it("explains why an unpriced item cannot be bought", () => {
    render(<ProductGrid products={[{ ...item, hasVariants: false, priceMinor: 0 }]} />);
    expect(screen.getByText("Cena není dostupná").textContent).toContain("Cena v OntOS je nulová");
  });

  it("shows which variant a search hit stands for and toggles that variant as a favourite", async () => {
    const user = userEvent.setup();
    const product = getProducts().find((candidate) => candidate.detail.variants.length > 2);
    assert.ok(product !== undefined);
    const [variant] = product.detail.variants;
    render(
      <ProductGrid
        products={[
          {
            ...toProductSummary(product),
            detailHref: `/produkt/${product.slug}?variantIds=${variant.id}#product-variants`,
            priceIsFrom: false,
            priceMinor: variant.priceMinor,
            searchMatchLabel: `Varianta: ${variant.label} · SKU ${variant.sku}`,
            variantId: variant.id,
          },
        ]}
      />,
    );
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toContain(
      `/cs/produkt/${product.slug}?variantIds=${variant.id}#product-variants`,
    );
    await user.click(screen.getByRole("button", { pressed: false }));
    const selected = screen.getByRole("button", { pressed: true });
    expect(screen.getByText(`Varianta: ${variant.label} · SKU ${variant.sku}`)).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(favoritesStorageKey) ?? "null")).toEqual([
      { productId: product.id, productSlug: product.slug, variantId: variant.id },
    ]);

    await user.click(selected);
    expect(screen.getByRole("button", { pressed: false })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(favoritesStorageKey) ?? "null")).toEqual([]);
  });
});
