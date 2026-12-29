import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";

import { FeaturedProductGrid } from "@/components/featured-product-grid";
import { fixtureCatalog } from "../support/catalog-fixture";
import { renderStorefront } from "../support/storefront";

const products = fixtureCatalog
  .getProducts()
  .map(fixtureCatalog.toProductSummary)
  .filter((product) => product.hasVariants && product.priceIsFrom)
  .slice(0, 6);

afterEach(cleanup);

it("links each featured group to its variants, offers a favourite chooser and prioritizes the first four images", () => {
  renderStorefront(<FeaturedProductGrid products={products} />);
  const cards = screen.getAllByRole("article");
  expect(cards.map((card) => within(card).getByRole("img").getAttribute("loading"))).toEqual([
    "eager",
    "eager",
    "eager",
    "eager",
    "lazy",
    "lazy",
  ]);
  for (const [index, card] of cards.entries()) {
    const group = within(card);
    expect(group.getByRole("link", { name: "Vybrat variantu" }).getAttribute("href")).toBe(
      `/cs/produkt/${products[index].slug}`,
    );
    expect(
      group
        .getByRole("button", { name: /^Vybrat oblíbené varianty:/u })
        .getAttribute("aria-haspopup"),
    ).toBe("dialog");
  }
});
