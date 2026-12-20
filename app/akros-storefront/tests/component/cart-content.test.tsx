import { cleanup, screen, waitFor } from "@testing-library/react";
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

    await screen.findByRole("spinbutton");
    expect(screen.getByRole("spinbutton")).toHaveProperty("value", "2");

    const remove = screen
      .getByRole("spinbutton")
      .closest("tr")
      ?.querySelector("td:last-child button");
    if (!remove) {
      throw new Error("Missing removal action");
    }
    await user.click(remove);

    await waitFor(() => {
      expect(screen.queryByRole("spinbutton")).toBeNull();
    });
    expect(JSON.parse(window.localStorage.getItem("akros-demo-cart-v3") ?? "null")).toEqual({
      lines: [],
      version: 3,
    });

    view.unmount();
    renderStorefront(
      <CartProvider storage={window.localStorage}>
        <CartContent />
      </CartProvider>,
    );

    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("spinbutton")).toBeNull();
  });
});
