import { renderStorefront } from "../support/storefront";
import { settleBrowser } from "../support/browser";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { toaster } from "@techsio/ui-kit/molecules/toast";
import { AddToCartButton } from "@/features/cart/add-to-cart-button";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { CartNotifications } from "@/features/cart/cart-notifications";
import { CartContent } from "@/features/cart/cart-content";
import { browserAt, serveHttp } from "../support/http";
import type { CartItemSnapshot, CartState } from "@/features/cart/cart-state";

const isHTMLElement = (value: Element | null): value is HTMLElement =>
  value !== null &&
  value !== undefined &&
  Object.prototype.isPrototypeOf.call(HTMLElement.prototype, value);

const item: CartItemSnapshot = {
  imageAlt: "Tyč",
  imageSrc: "/rod.jpg",
  minimumQuantity: 0.5,
  name: "Tyč",
  priceMinor: 1000,
  productId: "rod",
  sku: "ROD-A2",
  slug: "rod",
  stockCount: 3.5,
  unit: "m",
  variantId: "rod-a2",
  variantLabel: "Tyč 6 mm / A2",
};

const CartProbe = () => {
  const { cart, dispatch } = useCart();
  return (
    <>
      <input data-testid="cart-lines" readOnly type="hidden" value={JSON.stringify(cart.lines)} />
      <button data-testid="clear-cart" onClick={() => dispatch({ type: "clear" })} type="button">
        Vyprázdnit košík
      </button>
    </>
  );
};

const renderCart = (quantity = 0.5, product = item) =>
  renderStorefront(
    <StrictMode>
      <CartProvider>
        <div data-testid="purchase">
          <AddToCartButton item={product} quantity={quantity} />
        </div>
        <CartContent />
        <CartProbe />
        <CartNotifications />
      </CartProvider>
    </StrictMode>,
  );

const addButton = () => within(screen.getByTestId("purchase")).getByRole("button");
const lines = (): CartState["lines"] =>
  JSON.parse(screen.getByTestId<HTMLInputElement>("cart-lines").value);

const removeLine = (variantId: string) => {
  const index = lines().findIndex((line) => line.variantId === variantId);
  const remove = [
    ...document.querySelectorAll<HTMLButtonElement>(
      "[data-sf-cart-items] tbody td:last-child button",
    ),
  ].at(index);
  if (index === -1 || !remove) {
    throw new Error(`Missing removal action for ${variantId}`);
  }
  return remove;
};
const removalAction = (action: "undo" | "close") => {
  const notice = document.querySelector<HTMLElement>("[data-sf-cart-notification]:has(output)");
  if (!notice) {
    throw new Error("Missing removal notice");
  }
  const actions = within(notice).getAllByRole("button");
  expect(actions).toHaveLength(2);
  return actions[action === "undo" ? 0 : 1];
};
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
  window.localStorage.clear();
  toaster.remove();
});
afterEach(async () => {
  cleanup();
  toaster.remove();
  await network.idle();
  await network.close();
});

describe("cart action notifications", () => {
  it("confirms the precise variant and quantity without taking focus or stacking repeated additions", async () => {
    const user = userEvent.setup();
    renderCart();
    const add = addButton();
    await user.click(add);
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    const notification = document.querySelector("[data-sf-cart-notification]");
    if (!isHTMLElement(notification)) {
      throw new Error("Missing notification");
    }
    expect(lines()).toMatchObject([{ quantity: 0.5, variantId: "rod-a2" }]);
    expect(within(notification).getByRole("link").getAttribute("href")).toBe("/cs/kosik");
    expect(document.activeElement).toBe(add);
    await user.click(add);
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    expect(lines()[0].quantity).toBe(1);
    expect(document.querySelectorAll("[data-sf-cart-notification]")).toHaveLength(1);
  });

  it("rejects an owner stock refusal instead of silently reducing quantity or announcing success", async () => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [{ ...item, quantity: 3 }], version: 3 }),
    );
    const user = userEvent.setup();
    renderCart(1);
    await screen.findByDisplayValue("3");
    await user.click(addButton());
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    await screen.findByRole("alert");
    expect(lines()[0].quantity).toBe(3);
    expect(document.querySelector("[data-sf-cart-notification]")).toBeNull();
  });

  it("does not announce restored storage as a new addition", async () => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [{ ...item, quantity: 2 }], version: 3 }),
    );
    renderCart();
    await screen.findByDisplayValue("2");
    await settleBrowser();
    expect(document.querySelector("[data-sf-cart-notification]")).toBeNull();
  });

  it("does not confuse decimal arithmetic with a stock limit", async () => {
    const fractional = { ...item, minimumQuantity: 0.1 };
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        lines: [{ ...fractional, quantity: 0.1 }],
        version: 3,
      }),
    );
    const user = userEvent.setup();
    renderCart(0.2, fractional);
    await screen.findByDisplayValue("0,1");
    await user.click(addButton());
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    expect(lines()[0].quantity).toBeCloseTo(0.3);
  });

  it("undoes removal with the original variant, quantity, and position without reverting other lines", async () => {
    const other = {
      ...item,
      quantity: 1,
      sku: "ROD-A4",
      variantId: "rod-a4",
      variantLabel: "Tyč 8 mm / A4",
    };
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [{ ...item, quantity: 2.5 }, other], version: 3 }),
    );
    const user = userEvent.setup();
    renderCart();
    await screen.findByDisplayValue("2,5");
    await user.click(removeLine("rod-a2"));
    await waitFor(() => removalAction("undo"));
    expect(lines()).toHaveLength(1);
    await user.click(document.querySelectorAll("[data-sf-cart-quantity] button")[1]);
    await user.click(removalAction("undo"));
    await waitFor(() => expect(lines()).toHaveLength(2));
    expect(lines().map((line) => [line.variantId, line.quantity])).toEqual([
      ["rod-a2", 2.5],
      ["rod-a4", 1.5],
    ]);
    expect(document.querySelector("[data-sf-cart-notification] output")).toBeNull();
  });

  it("merges undo into a re-added variant without overwriting the new quantity", async () => {
    const user = userEvent.setup();
    renderCart();
    const add = addButton();
    await user.click(add);
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    await user.click(removeLine("rod-a2"));
    await user.click(add);
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    await user.click(removalAction("undo"));
    await waitFor(() => expect(lines()[0].quantity).toBe(1));
    expect(lines()).toHaveLength(1);
  });

  it("clears pending undo when the cart is cleared", async () => {
    const user = userEvent.setup();
    renderCart();
    await user.click(addButton());
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    await user.click(removeLine("rod-a2"));
    await waitFor(() => removalAction("undo"));
    await user.click(screen.getByTestId("clear-cart"));
    await waitFor(() =>
      expect(document.querySelector("[data-sf-cart-notification] output")).toBeNull(),
    );
    expect(lines()).toHaveLength(0);
  });

  it("forgets undo after the notification is explicitly closed", async () => {
    const user = userEvent.setup();
    renderCart();
    await user.click(addButton());
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    await user.click(removeLine("rod-a2"));
    await waitFor(() => removalAction("undo"));
    await user.click(removalAction("close"));
    await waitFor(() =>
      expect(document.querySelector("[data-sf-cart-notification] output")).toBeNull(),
    );
    await user.click(addButton());
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    expect(lines()[0].quantity).toBe(0.5);
    expect(document.querySelector("[data-sf-cart-notification] output")).toBeNull();
  });

  it("keeps undo out of the way of the next removal and restores only the last row", async () => {
    const washer = { ...item, name: "Podložka", productId: "washer", unit: "ks" };
    const first = { ...washer, quantity: 2, variantId: "13", variantLabel: "Podložka 13" };
    const other = { ...washer, quantity: 1, variantId: "15", variantLabel: "Podložka 15" };
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        lines: [first, other],
        version: 3,
      }),
    );
    const user = userEvent.setup();
    renderCart();
    await user.click(await waitFor(() => removeLine("13")));
    const undo = await waitFor(() => removalAction("undo"));
    const next = removeLine("15");
    // DOM clicks alone bypass hit testing, even when a fixed toast covers the next row.
    expect(undo.closest('[data-scope="toast"]')).toBeNull();
    expect(next.compareDocumentPosition(undo)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await user.click(next);
    expect(document.querySelectorAll("[data-sf-cart-notification] output")).toHaveLength(1);
    await user.click(removalAction("undo"));
    await waitFor(() => expect(lines()).toHaveLength(1));
    expect(lines()[0].variantId).toBe("15");
    expect(lines()[0].quantity).toBe(1);
  });

  it("respects stock when undoing a removal after re-adding the variant", async () => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        lines: [{ ...item, quantity: 3 }],
        version: 3,
      }),
    );
    const user = userEvent.setup();
    renderCart(1);
    await screen.findByDisplayValue("3");
    await user.click(removeLine("rod-a2"));
    await user.click(addButton());
    await waitFor(() => expect(addButton().getAttribute("aria-disabled")).not.toBe("true"));
    await settleBrowser();
    await user.click(removalAction("undo"));
    await waitFor(() => expect(lines()[0].quantity).toBe(3.5));
  });
});
