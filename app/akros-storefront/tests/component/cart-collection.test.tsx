import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { CheckoutProvider, useCheckout } from "@/features/checkout/checkout-provider";
import { cartCollectionStorageKey } from "@/features/cart/cart-collection";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront } from "../support/storefront";

const item = {
  imageAlt: "Fixture",
  imageSrc: "/bolt.png",
  minimumQuantity: 1,
  name: "Fixture",
  priceMinor: 100,
  productId: "fixture",
  sku: "F",
  slug: "fixture",
  stockCount: 20,
  unit: "ks",
};
const Probe = () => {
  const { activeCartId, addCart, cart, carts, dispatch, removeCart, selectCart } = useCart();
  const { accountReady, draft, methods, ready, updateDraft } = useCheckout();
  return (
    <>
      <output aria-label="Active">{activeCartId}</output>
      <output aria-label="Quantity">{cart.lines[0]?.quantity ?? 0}</output>
      <output aria-label="Email">{ready ? draft.email : "loading"}</output>
      <output aria-label="Cart count">{carts.length}</output>
      <output aria-label="Checkout reads">
        {accountReady && methods.length > 0 ? "complete" : "loading"}
      </output>
      {carts.map((entry) => (
        <button key={entry.id} onClick={() => selectCart(entry.id)} type="button">
          {entry.name}
        </button>
      ))}
      <button onClick={() => dispatch({ item, quantity: 2, type: "add" })} type="button">
        Add item
      </button>
      <button onClick={() => addCart("Third")} type="button">
        Create cart
      </button>
      <button onClick={() => removeCart(activeCartId)} type="button">
        Delete active
      </button>
      <button
        onClick={() => updateDraft((value) => ({ ...value, email: "changed@example.com" }))}
        type="button"
      >
        Change email
      </button>
    </>
  );
};
const waitForCheckoutReads = () =>
  waitFor(() => expect(screen.getByLabelText("Checkout reads").textContent).toBe("complete"));

const renderCarts = async () => {
  const view = renderStorefront(
    <CartProvider>
      <CheckoutProvider>
        <Probe />
      </CheckoutProvider>
    </CartProvider>,
  );
  await waitForCheckoutReads();
  return view;
};
let network: Awaited<ReturnType<typeof serveHttp>>;
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});
beforeEach(async () => {
  // Checkout reads are incidental here; storage and cart selection remain the tested boundary.
  network = await serveHttp((request) => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/api/ontos/checkout") {
      return Response.json({
        paymentMethods: [
          {
            id: "CASH_ON_DELIVERY",
            priceMinor: 0,
            shippingMethodIds: ["collection"],
            title: "Dobírka (platba při převzetí)",
          },
        ],
        shippingMethods: [{ id: "collection", priceMinor: 0, title: "Osobní odběr" }],
      });
    }
    if (request.method === "GET" && path === "/api/ontos/account") {
      return Response.json({ account: null });
    }
    return new Response("Unknown endpoint", { status: 404 });
  });
  browserAt(network.origin);
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(
    "akros-demo-cart-v3",
    JSON.stringify({ lines: [{ ...item, quantity: 5 }], version: 3 }),
  );
});

describe("named demo carts", () => {
  it("migrates the existing cart, isolates contents and restores the active cart after remount", async () => {
    const user = userEvent.setup();
    const view = await renderCarts();
    await waitFor(() => expect(screen.getByLabelText("Quantity").textContent).toBe("5"));
    await user.click(screen.getByRole("button", { name: "Komisní košík" }));
    await waitForCheckoutReads();
    expect(screen.getByLabelText("Quantity").textContent).toBe("0");
    await user.click(screen.getByText("Add item"));
    await waitFor(() => expect(screen.getByLabelText("Quantity").textContent).toBe("2"));
    await user.click(screen.getByRole("button", { name: "Výchozí košík" }));
    await waitForCheckoutReads();
    expect(screen.getByLabelText("Quantity").textContent).toBe("5");
    await user.click(screen.getByRole("button", { name: "Komisní košík" }));
    await waitForCheckoutReads();
    await waitFor(() => {
      const stored = localStorage.getItem(cartCollectionStorageKey);
      if (stored === null) {
        throw new Error("Cart collection has not been persisted");
      }
      expect(JSON.parse(stored).activeCartId).toBe("commission");
    });
    view.unmount();
    await renderCarts();
    await waitFor(() => expect(screen.getByLabelText("Active").textContent).toBe("commission"));
    expect(screen.getByLabelText("Quantity").textContent).toBe("2");
  });

  it("creates an empty cart, restores a surviving cart when deleting and keeps the last cart", async () => {
    const user = userEvent.setup();
    await renderCarts();
    await screen.findByText("Výchozí košík");
    await user.click(screen.getByText("Create cart"));
    await waitForCheckoutReads();
    expect(screen.getByLabelText("Quantity").textContent).toBe("0");
    expect(screen.getByLabelText("Cart count").textContent).toBe("3");
    await user.click(screen.getByText("Delete active"));
    await waitForCheckoutReads();
    expect(screen.getByLabelText("Quantity").textContent).toBe("5");
    await user.click(screen.getByText("Delete active"));
    await waitForCheckoutReads();
    expect(screen.getByLabelText("Active").textContent).toBe("commission");
    await user.click(screen.getByText("Delete active"));
    expect(screen.getByLabelText("Cart count").textContent).toBe("1");
  });

  it("keeps the checkout draft separate for each cart", async () => {
    const user = userEvent.setup();
    await renderCarts();
    await waitFor(() => expect(screen.getByLabelText("Email").textContent).not.toBe("loading"));
    const original = screen.getByLabelText("Email").textContent;
    await user.click(screen.getByText("Change email"));
    await waitFor(() =>
      expect(screen.getByLabelText("Email").textContent).toBe("changed@example.com"),
    );
    await user.click(screen.getByRole("button", { name: "Komisní košík" }));
    await waitForCheckoutReads();
    await waitFor(() => expect(screen.getByLabelText("Email").textContent).toBe(original));
    await user.click(screen.getByRole("button", { name: "Výchozí košík" }));
    await waitForCheckoutReads();
    await waitFor(() =>
      expect(screen.getByLabelText("Email").textContent).toBe("changed@example.com"),
    );
  });

  it("preserves the legacy contents when the collection is corrupt", async () => {
    localStorage.setItem(
      cartCollectionStorageKey,
      '{"version":1,"carts":[{"id":"same","name":"One"},{"id":"same","name":"Two"}]}',
    );
    await renderCarts();
    await waitFor(() => expect(screen.getByLabelText("Quantity").textContent).toBe("5"));
    expect(screen.getByLabelText("Active").textContent).toBe("default");
  });
});
