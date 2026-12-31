import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useEffect } from "react";
import { afterEach, describe, expect, it } from "@rstest/core";

import { renderStorefront as render } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";

import { AddToCartButton } from "@/features/cart/add-to-cart-button";
import { MiniCart } from "@/features/cart/mini-cart";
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

const purchase = (stamp: string) => (
  <CartProvider>
    <MiniCart />
    <AddToCartButton item={{ ...item, priceGroupStamp: stamp }} quantity={10} />
  </CartProvider>
);

let network: Awaited<ReturnType<typeof serveHttp>> | null = null;
afterEach(async () => {
  cleanup();
  await network?.idle();
  await network?.close();
  network = null;
  localStorage.clear();
  sessionStorage.clear();
});

/** What another tab stored, and the event this tab gets for it. */
const storeInOtherTab = (value: string) => {
  localStorage.setItem("akros-demo-cart-v3", value);
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "akros-demo-cart-v3",
        newValue: value,
        storageArea: localStorage,
      }),
    );
  });
};

describe("CartProvider", () => {
  it("announces one line for repeated additions, keeping its price group and accumulating quantity without navigation", async () => {
    const user = userEvent.setup();
    const key = "akros-demo-cart-v3";
    const priceGroupStamp = "a".repeat(64);
    network = await serveHttp(async (request) => {
      if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST") {
        return new Response(null, { status: 404 });
      }
      const { cart }: { cart: CartState } = await request.json();
      return Response.json({ canCheckout: true, cart, issues: [], priceChanged: false });
    });
    const start = `${network.origin}/cs/produkt/screw`;
    browserAt(start);
    const view = render(purchase(priceGroupStamp));
    expect(screen.getByRole("link", { name: "Košík, 0 položek" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Přidat do košíku: Screw" }));
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(key) ?? "null").lines).toMatchObject([
        { priceGroupStamp, quantity: 10 },
      ]),
    );
    expect(screen.getByRole("link", { name: "Košík, 1 položka" })).toBeTruthy();
    view.unmount();
    render(purchase("b".repeat(64)));
    await screen.findByRole("link", { name: "Košík, 1 položka" });
    await user.click(screen.getByRole("button", { name: "Přidat do košíku: Screw" }));
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(key) ?? "null").lines).toMatchObject([
        { priceGroupStamp, quantity: 20 },
      ]),
    );
    expect(screen.getByRole("link", { name: "Košík, 1 položka" })).toBeTruthy();
    expect(window.location.href).toBe(start);
  });

  it("restores a decimal quantity just once in Strict Mode", async () => {
    localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        lines: [{ ...item, minimumQuantity: 0.5, quantity: 0.5, stockCount: 3.5, unit: "m" }],
        version: 3,
      }),
    );
    render(
      <StrictMode>
        <CartProvider>
          <MiniCart />
        </CartProvider>
      </StrictMode>,
    );
    await userEvent.hover(await screen.findByRole("link", { name: "Košík, 1 položka" }));
    expect(await screen.findByText("0,5 m")).toBeTruthy();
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

    const { unmount } = render(
      <CartProvider storage={storage} storageScope="AKROS-CZ">
        <MiniCart />
      </CartProvider>,
    );
    await screen.findByRole("link", { name: "Košík, 1 položka" });

    resetCustomerData();

    await screen.findByRole("link", { name: "Košík, 0 položek" });
    unmount();
    render(
      <CartProvider storage={storage} storageScope="AKROS-CZ">
        <MiniCart />
      </CartProvider>,
    );
    await screen.findByRole("link", { name: "Košík, 0 položek" });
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
  it("hydrates the guest cart when another tab writes the same storage key", async () => {
    render(
      <CartProvider>
        <MiniCart />
      </CartProvider>,
    );
    expect(screen.getByRole("link", { name: "Košík, 0 položek" })).toBeTruthy();
    const nextValue = JSON.stringify({
      lines: [{ ...item, quantity: 2 }],
      version: 3,
    });
    localStorage.setItem("akros-demo-cart-v3", nextValue);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "akros-demo-cart-v3",
        newValue: nextValue,
        oldValue: null,
        storageArea: localStorage,
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Košík, 1 položka" })).toBeTruthy(),
    );
  });

  it("never writes back what another tab stored, so its sign-in cannot merge the guest cart twice", async () => {
    render(
      <CartProvider>
        <MiniCart />
      </CartProvider>,
    );
    await waitFor(() => expect(localStorage.getItem("akros-demo-cart-v3")).not.toBeNull());
    // The other tab is signing in: its mark names the one merge attempt until the account confirms it.
    const signingIn = JSON.stringify({
      lines: [{ ...item, quantity: 2 }],
      merge: "33333333-3333-4333-8333-333333333333",
      version: 3,
    });
    storeInOtherTab(signingIn);
    expect(await screen.findByRole("link", { name: "Košík, 1 položka" })).toBeTruthy();
    expect(localStorage.getItem("akros-demo-cart-v3")).toBe(signingIn);
  });

  it("keeps its cart when another tab stores the same goods, and saves its own next change", async () => {
    const seen: CartState[] = [];
    const Watch = () => {
      const { cart, dispatch } = useCart();
      useEffect(() => {
        seen.push(cart);
      }, [cart]);
      return (
        <button
          onClick={() => dispatch({ cart: { lines: [], version: 3 }, type: "revalidate" })}
          type="button"
        >
          Empty
        </button>
      );
    };
    render(
      <CartProvider>
        <Watch />
      </CartProvider>,
    );
    storeInOtherTab(JSON.stringify({ lines: [{ ...item, quantity: 2 }], version: 3 }));
    const shown = seen.at(-1);
    expect(shown?.lines).toHaveLength(1);
    // The same goods with their fields in another order.
    storeInOtherTab(JSON.stringify({ lines: [{ quantity: 2, ...item }], version: 3 }));
    expect(seen.at(-1)).toBe(shown);
    await userEvent.click(screen.getByRole("button", { name: "Empty" }));
    expect(JSON.parse(localStorage.getItem("akros-demo-cart-v3") ?? "null").lines).toEqual([]);
  });
});
