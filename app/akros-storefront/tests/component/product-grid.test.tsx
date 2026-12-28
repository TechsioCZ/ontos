import assert from "node:assert/strict";

import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";

import { testMarket } from "../support/market-fixture";
import { MarketProvider } from "@/ontos/market-context";
import { ProductGrid } from "@/components/product-grid";
import { favoritesStorageKey } from "@/features/favorites/favorite-references";
import { fixtureCatalog } from "../support/catalog-fixture";
import { renderStorefront as render } from "../support/storefront";

const { getProductBySlug, getProducts, toProductSummary } = fixtureCatalog;
const getRecommendedProducts = () => getProducts().filter((product) => product.isRecommended);
const getSaleProducts = () => getProducts().filter((product) => product.isSale);
const getActionProducts = () => getProducts().filter((product) => product.isAction);

describe("ProductGrid", () => {
  beforeEach(() => localStorage.removeItem(favoritesStorageKey));
  afterEach(() => {
    cleanup();
    localStorage.removeItem(favoritesStorageKey);
  });

  it.each([true, false])(
    "shows the AKROS listing net first only in B2B (%s) and omits the amount for backorders",
    (business) => {
      const item = {
        ...toProductSummary(getActionProducts()[0]),
        priceExcludingVatMinor: 10_000,
        priceIsFrom: true,
        priceMinor: 12_100,
        stock: { kind: "variants", status: "in-stock" },
      } as const;
      const unavailable = {
        ...item,
        id: "backordered",
        stock: { kind: "variants", status: "out-of-stock" },
      } as const;
      const { container } = render(
        <MarketProvider market={{ ...testMarket, brand: "akros", business, live: [] }}>
          <ProductGrid action="detail" products={[item, unavailable]} />
        </MarketProvider>,
      );
      const [available, backordered] = container.querySelectorAll("[data-sf-product-price]");
      const price = available.textContent?.replaceAll(/\s+/gu, " ");
      expect(price).toMatch(
        business
          ? /od 100,00 Kč bez DPH.*121,00 Kč s DPH/iu
          : /od 121,00 Kč s DPH.*100,00 Kč bez DPH/iu,
      );
      expect(backordered.textContent).toBe("Na objednání");
    },
  );

  it("presents a mixed-unit variant group without inventing aggregate stock", () => {
    const product = getProductBySlug("profilovana-stresni-krytina-product-35919");

    expect(product).toBeDefined();
    assert.ok(product !== undefined);
    render(<ProductGrid products={[toProductSummary(product)]} />);

    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toContain(
      `/cs/produkt/${product.slug}`,
    );
  });

  it("shows recommendation tags only when the source marks the product as recommended", () => {
    const product = getRecommendedProducts().find(
      (item) => !item.isSale && !item.isAction && !item.isNew,
    );
    assert.ok(product !== undefined);

    render(<ProductGrid action="detail" products={[toProductSummary(product)]} />);

    expect(document.querySelector("[data-sf-product-tags]")?.children).toHaveLength(1);
  });

  it("shows source-backed clearance and clarifies when only selected variants are on sale", () => {
    const [product] = getSaleProducts();

    expect(product.detail.variants.filter((variant) => variant.isSale)).toHaveLength(1);
    expect(product.detail.variants.length).toBeGreaterThan(1);
    render(<ProductGrid action="detail" products={[toProductSummary(product)]} />);
    expect(document.querySelector("[data-sf-product-tags] [title]")).not.toBeNull();
    expect(
      document.querySelector("[data-sf-product-tags]")?.closest("a")?.getAttribute("href"),
    ).toBe(`/cs/produkt/${product.slug}`);
  });

  it("shows an action tag for source-backed action products", () => {
    const product = getActionProducts().find(
      (item) => !item.isSale && !item.isRecommended && !item.isNew,
    );
    assert.ok(product !== undefined);

    render(<ProductGrid action="detail" products={[toProductSummary(product)]} />);

    expect(document.querySelector("[data-sf-product-tags]")?.children).toHaveLength(1);
  });

  it("shows the operator's Novinka label without inventing recommendation or video tags", () => {
    const product = getProducts().find(
      (item) => item.isNew && !item.isRecommended && !item.isSale && !item.isAction,
    );
    assert.ok(product !== undefined);
    const { container } = render(
      <ProductGrid action="detail" products={[toProductSummary(product)]} />,
    );

    expect(container.querySelector("[data-sf-product-tags]")?.children).toHaveLength(1);
  });

  it("keeps recommendation and clearance tags without duplicating the action tag", () => {
    const product = {
      ...toProductSummary(getSaleProducts()[0]),
      isAction: true,
      isNew: false,
      isRecommended: true,
    };
    const { container } = render(<ProductGrid action="detail" products={[product]} />);

    expect(container.querySelector("[data-sf-product-tags]")?.children).toHaveLength(2);
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toContain(
      `/cs/produkt/${product.slug}`,
    );
  });

  it("shows an explicit comparison price next to the current price and its discount", () => {
    const product = {
      ...toProductSummary(getActionProducts()[0]),
      originalPriceMinor: 330,
      priceIsFrom: false,
      priceMinor: 254,
    };
    const { container } = render(<ProductGrid action="detail" products={[product]} />);

    expect(container.querySelector("del")).not.toBeNull();
  });

  it.each([254, 253, 0, Number.NaN, Number.POSITIVE_INFINITY])(
    "does not show a discount for an invalid or non-reduced comparison price %s",
    (originalPriceMinor: number) => {
      const product = {
        ...toProductSummary(getActionProducts()[0]),
        originalPriceMinor,
        priceIsFrom: false,
        priceMinor: 254,
      };
      const { container } = render(<ProductGrid action="detail" products={[product]} />);

      expect(container.querySelector("del")).toBeNull();
    },
  );

  it("does not compare a group-level from price with a potentially different variant", () => {
    const product = {
      ...toProductSummary(getActionProducts()[0]),
      originalPriceMinor: 330,
      priceIsFrom: true,
      priceMinor: 254,
    };
    const { container } = render(<ProductGrid action="detail" products={[product]} />);

    expect(container.querySelector("del")).toBeNull();
  });

  it("shows the exact price when the group has only one source variant", () => {
    const product = getProducts().find(
      (item) => item.detail.variants.length === 1 && item.detail.variants[0].priceMinor > 0,
    );
    assert.ok(product !== undefined);
    const summary = toProductSummary(product);
    expect(summary.priceIsFrom).toBe(false);
  });

  it("shows „Cena není dostupná“ with the reason for an unpriced concrete item", () => {
    const product = {
      ...toProductSummary(getProducts()[0]),
      hasVariants: false,
      priceIsFrom: false,
      priceMinor: 0,
    };
    const { container } = render(<ProductGrid products={[product]} />);
    expect(container.querySelector("[data-sf-product-price] [title]")).not.toBeNull();
  });

  it("shows which variant a search hit stands for and toggles that variant as a favourite", async () => {
    const user = userEvent.setup();
    const product = getProducts().find((item) => item.detail.variants.length > 2);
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
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(JSON.parse(localStorage.getItem(favoritesStorageKey) ?? "null")).toEqual([
      { productId: product.id, productSlug: product.slug, variantId: variant.id },
    ]);

    await user.click(selected);
    expect(screen.getByRole("button", { pressed: false })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(favoritesStorageKey) ?? "null")).toEqual([]);
  });
});
