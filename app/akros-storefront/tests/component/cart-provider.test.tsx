import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";

import { renderStorefront as render } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";

import { AddToCartButton } from "@/features/cart/add-to-cart-button";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { resetCustomerData } from "@/features/cart/reset-customer-data";

import type { CartItemSnapshot, CartState } from "@/features/cart/cart-state";

const item: CartItemSnapshot = {
  imageAlt: "Screw",
  imageSrc: "/screw.png",
  minimumQuantity: 1,
  name: "Screw",
  priceMinor: 1290,
  productId: "product-screw",
  sku: "SKU-1",
  slug: "screw",
  stockCount: 100,
  unit: "ks",
};

const CartCount = () => {
  const { itemCount } = useCart();

  return <input data-testid="item-count" readOnly type="hidden" value={itemCount} />;
};

const CartQuantity = () => {
  const { cart } = useCart();

  return (
    <input
      data-testid="line-quantity"
      readOnly
      type="hidden"
      value={cart.lines[0]?.quantity ?? 0}
    />
  );
};

afterEach(cleanup);

describe("CartProvider", () => {
  it("updates the announced cart count without navigating away", async () => {
    const user = userEvent.setup();

    render(
      <CartProvider storage={null}>
        <CartCount />
        <AddToCartButton item={item} />
      </CartProvider>,
    );

    await user.click(screen.getByRole("button"));
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("item-count").value).toBe("1"));
    await user.click(screen.getByRole("button"));

    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("item-count").value).toBe("1"));
  });

  it("keeps the previous group baseline when merging an equally priced item", async () => {
    const user = userEvent.setup();
    const storage = window.localStorage;
    const key = "akros-demo-cart-v3";
    const priceGroupStamp = "a".repeat(64);
    storage.clear();
    storage.setItem(
      key,
      JSON.stringify({ lines: [{ ...item, priceGroupStamp, quantity: 1 }], version: 3 }),
    );
    render(
      <CartProvider storage={storage}>
        <CartQuantity />
        <AddToCartButton item={{ ...item, priceGroupStamp: "b".repeat(64) }} />
      </CartProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId<HTMLInputElement>("line-quantity").value).toBe("1"),
    );
    await user.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(JSON.parse(storage.getItem(key) ?? "null")).toMatchObject({
        lines: [{ priceGroupStamp, quantity: 2 }],
      }),
    );
  });

  it("adds the requested minimum order quantity", async () => {
    const user = userEvent.setup();

    render(
      <CartProvider storage={null}>
        <CartQuantity />
        <AddToCartButton item={item} quantity={10} />
      </CartProvider>,
    );

    await user.click(screen.getByRole("button"));

    await waitFor(() =>
      expect(screen.getByTestId<HTMLInputElement>("line-quantity").value).toBe("10"),
    );
  });

  it("restores a persisted quantity only once in Strict Mode", async () => {
    const storage = window.localStorage;
    storage.clear();
    storage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        lines: [{ ...item, quantity: 2 }],
        version: 3,
      }),
    );

    render(
      <StrictMode>
        <CartProvider storage={storage}>
          <CartCount />
        </CartProvider>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(screen.getByTestId<HTMLInputElement>("item-count").value).toBe("1");
    });
  });

  it("forgets every market's carts and the checkout when the customer changes, and stays empty", async () => {
    const storage = window.localStorage;
    storage.clear();
    sessionStorage.clear();
    const stored = JSON.stringify({
      lines: [{ ...item, quantity: 2, yourPrice: true }],
      version: 3,
    });
    storage.setItem("akros-demo-cart-v3:AKROS-CZ", stored);
    storage.setItem("akros-demo-cart-v3:AKROS-SK", stored);
    storage.setItem("akros-demo-carts-v1:AKROS-SK", "{}");
    storage.setItem("akros-demo-cart-v3", stored);
    storage.setItem("favorites", "kept");
    sessionStorage.setItem("sf-checkout-v2:AKROS-CZ:default", "{}");
    sessionStorage.setItem("sf-checkout-guest", "{}");
    sessionStorage.setItem("akros-ontos-pending:AKROS-CZ:default", "{}");
    sessionStorage.setItem("sf-guest-order", "{}");
    sessionStorage.setItem("unrelated", "kept");

    const { rerender } = render(
      <CartProvider storage={storage} storageScope="AKROS-CZ">
        <CartCount />
      </CartProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId<HTMLInputElement>("item-count").value).toBe("1");
    });

    resetCustomerData();

    await waitFor(() => {
      expect(screen.getByTestId<HTMLInputElement>("item-count").value).toBe("0");
    });
    rerender(
      <CartProvider storage={storage} storageScope="AKROS-CZ">
        <CartCount />
      </CartProvider>,
    );
    expect(screen.getByTestId<HTMLInputElement>("item-count").value).toBe("0");
    // The mounted provider saves its emptied carts; nothing of the other market or the checkout is left.
    await waitFor(() => {
      expect(JSON.parse(storage.getItem("akros-demo-cart-v3:AKROS-CZ") ?? "null")).toEqual({
        lines: [],
        version: 3,
      });
    });
    expect(storage.getItem("akros-demo-cart-v3:AKROS-SK")).toBeNull();
    expect(storage.getItem("akros-demo-carts-v1:AKROS-SK")).toBeNull();
    expect(storage.getItem("akros-demo-cart-v3")).toBeNull();
    expect(storage.getItem("favorites")).toBe("kept");
    expect(Object.keys(sessionStorage)).toEqual(["unrelated"]);
  });

  it("restores a persisted decimal quantity", async () => {
    const storage = window.localStorage;
    storage.clear();
    storage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        lines: [
          {
            ...item,
            minimumQuantity: 0.5,
            quantity: 0.5,
            stockCount: 3.5,
            unit: "m",
          },
        ],
        version: 3,
      }),
    );

    render(
      <CartProvider storage={storage}>
        <CartQuantity />
      </CartProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId<HTMLInputElement>("line-quantity").value).toBe("0.5");
    });
  });
});

// Every add crosses a real loopback HTTP exchange before the provider changes its state.
let network: Awaited<ReturnType<typeof serveHttp>>;
beforeEach(async () => {
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    const { cart }: { cart: CartState } = await request.json();
    const blocked = cart.lines.some((line) => line.quantity > line.stockCount);
    return Response.json({
      canCheckout: !blocked,
      cart,
      issues: blocked ? ["OntOS: požadované množství není skladem."] : [],
      priceChanged: false,
    });
  });
  browserAt(network.origin);
});
afterEach(async () => {
  await network.idle();
  await network.close();
});
