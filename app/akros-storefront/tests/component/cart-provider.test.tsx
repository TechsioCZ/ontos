import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useEffect } from "react";
import { afterEach, describe, expect, it } from "@rstest/core";

import { renderStorefront as render } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";

import { AddToCartButton } from "@/features/cart/add-to-cart-button";
import { CartNotifications, CartRemovalNotice } from "@/features/cart/cart-notifications";
import { MiniCart } from "@/features/cart/mini-cart";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { resetCustomerData } from "@/features/cart/reset-customer-data";
import { parseStoredCart } from "@/features/cart/cart-storage";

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

const nut = { ...item, name: "Nut", productId: "product-nut", sku: "SKU-2" };
const cartJson = (...lines: CartState["lines"]) => JSON.stringify({ lines, version: 3 });

const restoreFromCache = (persisted: boolean) => {
  act(() => {
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  });
};

const showTab = (visibilityState: "hidden" | "visible") => {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: visibilityState,
  });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  Reflect.deleteProperty(document, "visibilityState");
};

const UndoProbe = () => {
  const { dispatch, feedback, removedItem } = useCart();
  return (
    <>
      <button onClick={() => dispatch({ productId: item.productId, type: "remove" })} type="button">
        Remove
      </button>
      <button onClick={() => dispatch({ item: nut, quantity: 1, type: "add" })} type="button">
        Add nut
      </button>
      <data data-testid="feedback" value={feedback?.kind ?? ""} />
      <data data-testid="removed" value={removedItem?.line.sku ?? ""} />
    </>
  );
};

const CheckProbe = () => {
  const { cart, dispatch } = useCart();
  return (
    <>
      <button
        // A later check found less stock than the line asks for; reading it back would lower the quantity.
        onClick={() =>
          dispatch({
            cart: { lines: [{ ...item, quantity: 5, stockCount: 3 }], version: 3 },
            type: "revalidate",
          })
        }
        type="button"
      >
        Check
      </button>
      <data data-testid="quantity" value={cart.lines[0]?.quantity ?? 0} />
    </>
  );
};

const EditProbe = () => {
  const { cart, dispatch } = useCart();
  return (
    <>
      <button onClick={() => dispatch({ productId: item.productId, type: "remove" })} type="button">
        Remove
      </button>
      <button
        onClick={() => dispatch({ productId: item.productId, quantity: 7, type: "set-quantity" })}
        type="button"
      >
        Set seven
      </button>
      <button
        onClick={() => dispatch({ cart: { ...cart }, expectedCart: cart, type: "revalidate" })}
        type="button"
      >
        Accept check
      </button>
    </>
  );
};

const OrderedProbe = ({ quantity }: { quantity: number }) => {
  const { cart, clearCart } = useCart();
  return (
    <>
      <button onClick={() => clearCart("default", [{ ...item, quantity }])} type="button">
        Ordered
      </button>
      <data data-testid="quantity" value={cart.lines[0]?.quantity ?? 0} />
    </>
  );
};

/** Wakes the tab after a commit that shows the nut, before the passive effect has stored it. */
const WakeBeforeStored = () => {
  const { cart, dispatch } = useCart();
  const added = cart.lines.some((line) => line.sku === nut.sku);
  useEffect(() => {
    if (added) {
      document.dispatchEvent(new Event("visibilitychange"));
    }
  }, [added]);
  return (
    <button onClick={() => dispatch({ item: nut, quantity: 1, type: "add" })} type="button">
      Add nut
    </button>
  );
};

const storedLines = () => JSON.parse(localStorage.getItem("akros-demo-cart-v3") ?? "null").lines;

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

  it("shows what is stored now when a late event carries an older write of another tab", async () => {
    render(
      <CartProvider>
        <MiniCart />
      </CartProvider>,
    );
    const stale = JSON.stringify({ lines: [{ ...item, quantity: 2 }], version: 3 });
    const current = JSON.stringify({
      lines: [
        { ...item, quantity: 2 },
        { ...item, name: "Nut", productId: "product-nut", quantity: 1, sku: "SKU-2" },
      ],
      version: 3,
    });
    // This tab's own write came after the other tab's, whose event arrives only now.
    localStorage.setItem("akros-demo-cart-v3", current);
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "akros-demo-cart-v3",
          newValue: stale,
          storageArea: localStorage,
        }),
      );
    });
    expect(await screen.findByRole("link", { name: "Košík, 2 položky" })).toBeTruthy();
    expect(localStorage.getItem("akros-demo-cart-v3")).toBe(current);
  });

  const screw = { ...item, quantity: 2 };
  const silentNut = { ...nut, quantity: 1 };

  it.each([
    { button: "Remove", lines: [silentNut], link: "Košík, 1 položka" },
    {
      button: "Set seven",
      lines: [{ ...screw, quantity: 7 }, silentNut],
      link: "Košík, 2 položky",
    },
    { button: "Accept check", lines: [screw, silentNut], link: "Košík, 2 položky" },
  ])(
    "edits what another tab stored before its event has arrived: $button",
    async ({ button, lines, link }) => {
      localStorage.setItem("akros-demo-cart-v3", cartJson(screw));
      render(
        <CartProvider>
          <MiniCart />
          <EditProbe />
        </CartProvider>,
      );
      await screen.findByRole("link", { name: "Košík, 1 položka" });
      localStorage.setItem("akros-demo-cart-v3", cartJson(screw, silentNut));
      await userEvent.click(screen.getByRole("button", { name: button }));
      expect(screen.getByRole("link", { name: link })).toBeTruthy();
      expect(storedLines()).toEqual(lines);
    },
  );

  it("does not undo a removal over a cart another tab stored before its event has arrived", async () => {
    localStorage.setItem("akros-demo-cart-v3", cartJson(screw));
    render(
      <CartProvider>
        <MiniCart />
        <CartRemovalNotice />
        <EditProbe />
      </CartProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const undo = screen.getByRole("button", { name: "Obnovit" });
    const other = cartJson(silentNut);
    localStorage.setItem("akros-demo-cart-v3", other);
    await userEvent.click(undo);
    expect(screen.getByRole("link", { name: "Košík, 1 položka" })).toBeTruthy();
    expect(localStorage.getItem("akros-demo-cart-v3")).toBe(other);
  });

  it("keeps the undo of its own removal across a next edit when storage holds the shown cart", async () => {
    localStorage.setItem("akros-demo-cart-v3", cartJson(screw));
    render(
      <CartProvider>
        <UndoProbe />
      </CartProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await userEvent.click(screen.getByRole("button", { name: "Add nut" }));
    expect(screen.getByTestId<HTMLDataElement>("removed").value).toBe("SKU-1");
    expect(storedLines()).toMatchObject([{ sku: "SKU-2" }]);
  });

  it("keeps its cart when another tab writes a different key", async () => {
    localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [{ ...item, quantity: 2 }], version: 3 }),
    );
    render(
      <CartProvider>
        <MiniCart />
      </CartProvider>,
    );
    await screen.findByRole("link", { name: "Košík, 1 položka" });
    const other = JSON.stringify({ lines: [], version: 3 });
    // Both keys changed, but only the other key's event has arrived.
    localStorage.setItem("akros-demo-cart-v3", other);
    localStorage.setItem("akros-demo-cart-v3:AKROS-SK", other);
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "akros-demo-cart-v3:AKROS-SK",
          newValue: other,
          storageArea: localStorage,
        }),
      );
    });
    expect(screen.getByRole("link", { name: "Košík, 1 položka" })).toBeTruthy();
  });

  it("refuses an addition when another tab stored a new cart whose event has not arrived", async () => {
    const quoteRequested = Promise.withResolvers<null>();
    const answer = Promise.withResolvers<null>();
    network = await serveHttp(async (request) => {
      const { cart }: { cart: CartState } = await request.json();
      quoteRequested.resolve(null);
      await answer.promise;
      return Response.json({ canCheckout: true, cart, issues: [], priceChanged: false });
    });
    browserAt(`${network.origin}/cs/produkt/screw`);
    render(
      <CartProvider>
        <MiniCart />
        <AddToCartButton item={item} />
        <CartNotifications />
      </CartProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Přidat do košíku: Screw" }));
    await quoteRequested.promise;
    const other = cartJson({ ...nut, quantity: 1 });
    localStorage.setItem("akros-demo-cart-v3", other);
    act(() => {
      answer.resolve(null);
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("změnil");
    expect(localStorage.getItem("akros-demo-cart-v3")).toBe(other);
    expect(screen.getByRole("link", { name: "Košík, 1 položka" })).toBeTruthy();
  });

  it("drops the undo and the message of its own cart when it takes another tab's cart", async () => {
    localStorage.setItem("akros-demo-cart-v3", cartJson({ ...item, quantity: 2 }));
    render(
      <CartProvider>
        <UndoProbe />
      </CartProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await userEvent.click(screen.getByRole("button", { name: "Add nut" }));
    expect(screen.getByTestId<HTMLDataElement>("removed").value).toBe("SKU-1");
    expect(screen.getByTestId<HTMLDataElement>("feedback").value).toBe("added");
    storeInOtherTab(cartJson({ ...item, quantity: 2 }));
    expect(screen.getByTestId<HTMLDataElement>("removed").value).toBe("");
    expect(screen.getByTestId<HTMLDataElement>("feedback").value).toBe("");
  });

  it.each([
    { name: "restored from the back/forward cache", wake: () => restoreFromCache(true) },
    { name: "shown again", wake: () => showTab("visible") },
  ])(
    "reads the stored cart again when the tab is $name",
    async ({ wake }: { wake: () => void }) => {
      render(
        <CartProvider>
          <MiniCart />
        </CartProvider>,
      );
      const other = cartJson({ ...item, quantity: 2 });
      localStorage.setItem("akros-demo-cart-v3", other);
      restoreFromCache(false);
      showTab("hidden");
      expect(screen.getByRole("link", { name: "Košík, 0 položek" })).toBeTruthy();
      wake();
      expect(await screen.findByRole("link", { name: "Košík, 1 položka" })).toBeTruthy();
      expect(localStorage.getItem("akros-demo-cart-v3")).toBe(other);
    },
  );

  it.each<{ accountBacked: false | null; name: string; unmounts: boolean }>([
    { accountBacked: false, name: "after it unmounts", unmounts: true },
    { accountBacked: null, name: "while the owner is not a guest", unmounts: false },
  ])("does not read the stored cart on waking $name", ({ accountBacked, unmounts }) => {
    let reads = 0;
    const storage: Storage = {
      clear: () => localStorage.clear(),
      getItem: (key) => {
        reads += 1;
        return localStorage.getItem(key);
      },
      key: (index) => localStorage.key(index),
      length: 0,
      removeItem: (key) => localStorage.removeItem(key),
      setItem: (key, value) => localStorage.setItem(key, value),
    };
    const view = render(
      <CartProvider accountBacked={accountBacked} storage={storage}>
        <MiniCart />
      </CartProvider>,
    );
    if (unmounts) {
      view.unmount();
    }
    const mounted = reads;
    restoreFromCache(true);
    showTab("visible");
    expect(reads).toBe(mounted);
  });

  it("keeps its cart on waking when only the stored form of its own cart differs", () => {
    render(
      <CartProvider>
        <CheckProbe />
      </CartProvider>,
    );
    act(() => {
      screen.getByRole("button", { name: "Check" }).click();
    });
    // Another tab stores the same goods in another form, so the raw strings differ.
    localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify(JSON.parse(localStorage.getItem("akros-demo-cart-v3") ?? "null"), null, 1),
    );
    restoreFromCache(true);
    expect(screen.getByTestId<HTMLDataElement>("quantity").value).toBe("5");
  });

  it.each([
    { minimumQuantity: 100, ordered: 150, quantityStep: 50, stored: 200 },
    { minimumQuantity: 5, ordered: 5, quantityStep: 1, stored: 6 },
  ])(
    "raises what an order left of a line to its minimum $minimumQuantity, as the stored cart reads",
    async ({ minimumQuantity, ordered, quantityStep, stored }) => {
      const line = { ...item, minimumQuantity, quantity: stored, quantityStep, stockCount: 1000 };
      localStorage.setItem("akros-demo-cart-v3", cartJson(line));
      render(
        <CartProvider>
          <OrderedProbe quantity={ordered} />
        </CartProvider>,
      );
      await userEvent.click(screen.getByRole("button", { name: "Ordered" }));
      expect(screen.getByTestId<HTMLDataElement>("quantity").value).toBe(String(minimumQuantity));
      expect(storedLines()).toEqual(
        parseStoredCart(localStorage.getItem("akros-demo-cart-v3")).lines,
      );
      expect(storedLines()).toMatchObject([{ quantity: minimumQuantity }]);
    },
  );

  it("keeps its newest cart when it wakes before that cart is stored", async () => {
    localStorage.setItem("akros-demo-cart-v3", cartJson(screw));
    render(
      <CartProvider>
        <MiniCart />
        <WakeBeforeStored />
      </CartProvider>,
    );
    await screen.findByRole("link", { name: "Košík, 1 položka" });
    const before = localStorage.getItem("akros-demo-cart-v3") ?? "";
    await userEvent.click(screen.getByRole("button", { name: "Add nut" }));
    expect(screen.getByRole("link", { name: "Košík, 2 položky" })).toBeTruthy();
    expect(storedLines()).toMatchObject([{ sku: "SKU-1" }, { sku: "SKU-2" }]);
    // A change another tab really made is still taken, even back to what was stored before the addition.
    localStorage.setItem("akros-demo-cart-v3", before);
    showTab("visible");
    expect(screen.getByRole("link", { name: "Košík, 1 položka" })).toBeTruthy();
    expect(localStorage.getItem("akros-demo-cart-v3")).toBe(before);
  });
});
