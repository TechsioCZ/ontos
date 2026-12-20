import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "@rstest/core";

import { FeaturedProductGrid } from "@/components/featured-product-grid";
import { fixtureCatalog } from "../support/catalog-fixture";
import { renderStorefront } from "../support/storefront";

const products = fixtureCatalog
  .getProducts()
  .map(fixtureCatalog.toProductSummary)
  .filter((product) => product.hasVariants && product.priceIsFrom)
  .slice(0, 6);

const renderFeatured = () => {
  renderStorefront(<FeaturedProductGrid products={products} />);
  return screen.getAllByRole("article");
};

afterEach(cleanup);

describe("Featured card information", () => {
  it("offers each featured group its own choose-variant destination", () => {
    const cards = renderFeatured();

    expect(
      cards.map((card) =>
        within(card)
          .getAllByRole("link")
          .map((link) => link.getAttribute("href")),
      ),
    ).toEqual(
      products.map((product) => Array.from({ length: 3 }, () => `/cs/produkt/${product.slug}`)),
    );
  });

  it("loads the first four featured images eagerly and subsequent images lazily", () => {
    const cards = renderFeatured();

    expect(cards.map((card) => within(card).getByRole("img").getAttribute("loading"))).toEqual([
      "eager",
      "eager",
      "eager",
      "eager",
      "lazy",
      "lazy",
    ]);
  });

  it("exposes a favourite-variant chooser on every featured group", () => {
    const cards = renderFeatured();

    for (const card of cards) {
      expect(card.querySelector('button[aria-haspopup="dialog"]')).not.toBeNull();
    }
  });
});
