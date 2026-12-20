import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { CheckoutProvider, useCheckout } from "@/features/checkout/checkout-provider";
import type { CartCollection } from "@/features/cart/cart-collection";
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
  const {
    activeCartId,
    addCart,
    cart,
    carts,
    dispatch,
    removeCart,
    renameCart,
    selectCart,
    transfer,
  } = useCart();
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
      <button onClick={() => renameCart("commission", "Stavba")} type="button">
        Rename
      </button>
      <button
        onClick={() => {
          transfer(cart.lines[0], "commission", false);
        }}
        type="button"
      >
        Copy
      </button>
      <button
        onClick={() => {
          transfer(cart.lines[0], "commission", true);
        }}
        type="button"
      >
        Move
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
    <CartProvider accountBacked>
      <CheckoutProvider>
        <Probe />
      </CheckoutProvider>
    </CartProvider>,
  );
  await waitForCheckoutReads();
  return view;
};
let persisted: CartCollection | null = null;
let revision = 0;
let network: Awaited<ReturnType<typeof serveHttp>>;
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});
beforeEach(async () => {
  persisted = null;
  revision = 0;
  // Checkout reads are incidental here; storage and cart selection remain the tested boundary.
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/ontos/carts") {
      if (request.method === "POST") {
        const body = await request.json();
        if (body.expectedRevision !== revision) {
          return new Response(null, { status: 409 });
        }
        persisted = body.command.collection;
        revision += 1;
        return Response.json({ revision });
      }
      return Response.json({
        collection: persisted ?? undefined,
        customerAccountId: "customer",
        marketId: "50000000-0000-4000-8000-000000000001",
        revision,
      });
    }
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
      expect(persisted?.activeCartId).toBe("commission");
      expect(localStorage.getItem("akros-demo-cart-v3")).toBeNull();
    });
    localStorage.clear();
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

  it("persists a rename and moves the original into a copy without clearing another cart", async () => {
    const user = userEvent.setup();
    await renderCarts();
    await screen.findByText("Komisní košík");
    await user.click(screen.getByText("Rename"));
    await user.click(screen.getByText("Copy"));
    expect(screen.getByLabelText("Quantity").textContent).toBe("5");
    await user.click(screen.getByText("Move"));
    await waitFor(() => expect(persisted?.carts[0].cart.lines).toEqual([]));
    expect(persisted?.carts[1].name).toBe("Stavba");
    expect(persisted?.carts[1].cart.lines[0].quantity).toBe(10);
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

  it("merges the guest into the active account cart once, leaving the other cart intact", async () => {
    const cart = { lines: [{ ...item, quantity: 2 }], version: 3 as const };
    persisted = {
      activeCartId: "site",
      carts: [
        { cart, id: "other", name: "Jiný" },
        { cart, id: "site", name: "Stavba" },
      ],
    };
    const view = await renderCarts();
    await waitFor(() => expect(screen.getByLabelText("Quantity").textContent).toBe("7"));
    expect(persisted.carts[0].cart.lines[0].quantity).toBe(2);
    view.unmount();
    await renderCarts();
    await waitFor(() => expect(screen.getByLabelText("Quantity").textContent).toBe("7"));
    expect(revision).toBe(1);
  });
});
