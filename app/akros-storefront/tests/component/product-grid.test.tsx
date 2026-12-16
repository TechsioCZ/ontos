import { testMoney } from "../support/market-fixture";
import assert from "node:assert/strict";

import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProductGrid } from "@/components/product-grid";
import { favoritesStorageKey } from "@/features/favorites/favorite-references";
import { formatPrice } from "@/lib/format";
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

  it("presents a mixed-unit variant group without inventing aggregate stock", () => {
    const product = getProductBySlug("profilovana-stresni-krytina-product-35919");

    expect(product).toBeDefined();
    assert.ok(product !== undefined);
    render(<ProductGrid products={[toProductSummary(product)]} />);

    expect(screen.getByText("Cena dle varianty")).toBeDefined();
    expect(screen.queryByText(/^od /u)).toBeNull();
    expect(screen.queryByText(/10,36/u)).toBeNull();
    expect(screen.getByText("Skladem")).toBeDefined();
    expect(screen.getByText("Více variant")).toBeDefined();
    expect(screen.getByRole("link", { name: "Vybrat variantu" }).getAttribute("href")).toBe(
      `/cs/produkt/${product.slug}`,
    );
    expect(screen.getByRole("button", { name: /^Vybrat oblíbené varianty: /u })).toBeDefined();
    expect(screen.queryByText(/2\s?929,4\s+ks/u)).toBeNull();
  });

  it("shows recommendation tags only when the source marks the product as recommended", () => {
    const product = getRecommendedProducts().find((item) => !item.isSale && !item.isAction);
    assert.ok(product !== undefined);

    render(<ProductGrid action="detail" products={[toProductSummary(product)]} />);

    expect(screen.getByText("Doporučujeme")).toBeDefined();
    expect(screen.queryByText("Doprodej")).toBeNull();
    expect(screen.queryByText("Akce")).toBeNull();
  });

  it("shows source-backed clearance and clarifies when only selected variants are on sale", () => {
    const [product] = getSaleProducts();

    expect(product.detail.variants.filter((variant) => variant.isSale)).toHaveLength(1);
    expect(product.detail.variants.length).toBeGreaterThan(1);
    render(<ProductGrid action="detail" products={[toProductSummary(product)]} />);

    const badge = screen.getByText("Doprodej");
    expect(badge.getAttribute("title")).toContain("vybraných variant");
    expect(badge.closest("a")?.getAttribute("href")).toBe(`/cs/produkt/${product.slug}`);
    expect(screen.queryByText("Akce")).toBeNull();
  });

  it("shows an action tag for source-backed action products", () => {
    const product = getActionProducts().find((item) => !item.isSale && !item.isRecommended);
    assert.ok(product !== undefined);

    render(<ProductGrid action="detail" products={[toProductSummary(product)]} />);

    expect(screen.getByText("Akce")).toBeDefined();
    expect(screen.queryByText("Doprodej")).toBeNull();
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
    expect(screen.getByText("Novinka")).toBeDefined();
    expect(screen.queryByText("Doporučujeme")).toBeNull();
    expect(screen.queryByText("Video")).toBeNull();
  });

  it("keeps recommendation and clearance tags without duplicating the action tag", () => {
    const product = {
      ...toProductSummary(getSaleProducts()[0]),
      isAction: true,
      isRecommended: true,
    };
    const { container } = render(<ProductGrid action="detail" products={[product]} />);

    expect(screen.getByText("Doporučujeme")).toBeDefined();
    expect(screen.getByText("Doprodej")).toBeDefined();
    expect(screen.queryByText("Akce")).toBeNull();
    expect(container.querySelector("[data-sf-product-tags]")?.children).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Vybrat variantu" }).getAttribute("href")).toBe(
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

    expect(screen.getByText("-23%")).toBeDefined();
    expect(screen.getByText("2,54 Kč")).toBeDefined();
    expect(container.querySelector("del")?.textContent?.replaceAll("\u00A0", " ")).toContain(
      "3,30 Kč",
    );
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
      expect(screen.queryByText(/^-\d+%$/u)).toBeNull();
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

    expect(screen.getByText("Cena dle varianty")).toBeDefined();
    expect(screen.queryByText(/2,54 Kč/u)).toBeNull();
    expect(container.querySelector("del")).toBeNull();
    expect(screen.queryByText("-23%")).toBeNull();
  });

  it("shows the exact price when the group has only one source variant", () => {
    const product = getProducts().find(
      (item) => item.detail.variants.length === 1 && item.detail.variants[0].priceMinor > 0,
    );
    assert.ok(product !== undefined);
    const summary = toProductSummary(product);
    expect(summary.priceIsFrom).toBe(false);
    render(<ProductGrid products={[summary]} />);
    expect(
      screen.getByText(
        formatPrice(product.detail.variants[0].priceMinor, testMoney).replaceAll(/\s/gu, " "),
      ),
    ).toBeDefined();
    expect(screen.queryByText("Cena dle varianty")).toBeNull();
    expect(screen.queryByText(/^od /u)).toBeNull();
  });

  it("shows „Cena není dostupná“ with the reason for an unpriced concrete item", () => {
    const product = {
      ...toProductSummary(getProducts()[0]),
      hasVariants: false,
      priceIsFrom: false,
      priceMinor: 0,
    };
    const { container } = render(<ProductGrid products={[product]} />);
    expect(screen.getByText("Cena není dostupná")).toBeDefined();
    expect(screen.queryByText("0,00 Kč")).toBeNull();
    expect(container.querySelector("[data-sf-product-price] [title]")?.getAttribute("title")).toBe(
      "Cena v OntOS je nulová, položku proto nelze objednat.",
    );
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
    expect(screen.getByText(`Varianta: ${variant.label} · SKU ${variant.sku}`)).toBeDefined();
    expect(
      screen.getByRole("button", { name: `Uložit ${product.name} do oblíbených` }),
    ).toBeDefined();
    expect(screen.getByRole("link", { name: "Vybrat variantu" }).getAttribute("href")).toBe(
      `/cs/produkt/${product.slug}?variantIds=${variant.id}#product-variants`,
    );
    await user.click(screen.getByRole("button", { name: `Uložit ${product.name} do oblíbených` }));
    const selected = screen.getByRole("button", {
      name: `Odebrat ${product.name} z oblíbených`,
    });
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(JSON.parse(localStorage.getItem(favoritesStorageKey) ?? "null")).toEqual([
      { productId: product.id, productSlug: product.slug, variantId: variant.id },
    ]);

    await user.click(selected);
    expect(
      screen
        .getByRole("button", { name: `Uložit ${product.name} do oblíbených` })
        .getAttribute("aria-pressed"),
    ).toBe("false");
    expect(JSON.parse(localStorage.getItem(favoritesStorageKey) ?? "null")).toEqual([]);
  });
});
