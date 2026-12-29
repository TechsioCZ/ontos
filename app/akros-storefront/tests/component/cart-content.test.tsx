import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";

import { CartContent } from "@/features/cart/cart-content";
import { CartProvider } from "@/features/cart/cart-provider";
import { renderStorefront } from "../support/storefront";

describe("CartContent", () => {
  afterEach(cleanup);

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("lets a shopper remove a persisted product from the cart", async () => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        lines: [
          {
            imageAlt: "Test product",
            imageSrc: "/akros/products/product-02.jpg",
            minimumQuantity: 1,
            name: "Test product",
            priceMinor: 100,
            productId: "product-screw",
            quantity: 2,
            sku: "SKU-1",
            slug: "test-product",
            stockCount: 20,
            unit: "ks",
          },
        ],
        version: 3,
      }),
    );

    const user = userEvent.setup();

    const view = renderStorefront(
      <CartProvider storage={window.localStorage}>
        <CartContent />
      </CartProvider>,
    );

    expect(await screen.findByRole("spinbutton")).toHaveProperty("value", "2");
    await user.click(screen.getByRole("button", { name: "Odebrat Test product" }));
    expect(await screen.findByText("Košík je zatím prázdný.")).toBeTruthy();

    view.unmount();
    renderStorefront(
      <CartProvider storage={window.localStorage}>
        <CartContent />
      </CartProvider>,
    );

    expect(await screen.findByText("Košík je zatím prázdný.")).toBeTruthy();
    expect(screen.queryByRole("spinbutton")).toBeNull();
  });
});
