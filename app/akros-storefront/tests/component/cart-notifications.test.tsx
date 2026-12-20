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
      <output aria-label="Stav košíku">{JSON.stringify(cart.lines)}</output>
      <button onClick={() => dispatch({ type: "clear" })} type="button">
        Vyprázdnit košík
      </button>
    </>
  );
};

const renderCart = (quantity = 0.5, product = item) =>
  renderStorefront(
    <StrictMode>
      <CartProvider>
        <AddToCartButton item={product} quantity={quantity} />
        <CartContent />
        <CartProbe />
        <CartNotifications />
      </CartProvider>
    </StrictMode>,
  );

const lines = (): CartState["lines"] =>
  JSON.parse(screen.getByLabelText("Stav košíku").textContent ?? "[]");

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
    const add = screen.getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" });
    await user.click(add);
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    expect(await screen.findByText("Přidáno do košíku")).not.toBeNull();
    const notification = screen.getByText("Přidáno do košíku").closest('[role="status"]');
    if (!isHTMLElement(notification)) {
      throw new Error("Missing notification");
    }
    expect(within(notification).getByText(/0,5 m/u)).not.toBeNull();
    expect(within(notification).getByText(/Tyč 6 mm \/ A2/u)).not.toBeNull();
    expect(
      within(notification).getByRole("link", { name: "Zobrazit košík" }).getAttribute("href"),
    ).toBe("/cs/kosik");
    expect(document.activeElement).toBe(add);
    await user.click(add);
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    expect(lines()[0].quantity).toBe(1);
    expect(screen.getAllByText("Přidáno do košíku")).toHaveLength(1);
  });

  it("announces the notification region and names its close button in Czech", async () => {
    const user = userEvent.setup();
    renderCart();
    await user.click(screen.getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    await screen.findByText("Přidáno do košíku");
    expect(document.querySelector('[aria-label="Oznámení"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="Notifications"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Zavřít oznámení" })).not.toBeNull();
  });

  it("rejects an owner stock refusal instead of silently reducing quantity or announcing success", async () => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [{ ...item, quantity: 3 }], version: 3 }),
    );
    const user = userEvent.setup();
    renderCart(1);
    await screen.findByDisplayValue("3");
    await user.click(screen.getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "OntOS: požadované množství není skladem.",
    );
    expect(lines()[0].quantity).toBe(3);
    expect(screen.queryByText("Přidáno do košíku")).toBeNull();
  });

  it("does not announce restored storage as a new addition", async () => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [{ ...item, quantity: 2 }], version: 3 }),
    );
    renderCart();
    await screen.findByDisplayValue("2");
    await settleBrowser();
    expect(screen.queryByText("Přidáno do košíku")).toBeNull();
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
    await user.click(screen.getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    expect(await screen.findByText("Přidáno 0,2 m.")).not.toBeNull();
    expect(screen.queryByText(/část požadovaného množství/u)).toBeNull();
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
    await user.click(screen.getByRole("button", { name: "Odebrat Tyč 6 mm / A2" }));
    expect(await screen.findByText("Položka odebrána")).not.toBeNull();
    expect(lines()).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Zvýšit množství: Tyč 8 mm / A4" }));
    await user.click(screen.getByRole("button", { name: "Obnovit" }));
    await waitFor(() => expect(lines()).toHaveLength(2));
    expect(lines().map((line) => [line.variantId, line.quantity])).toEqual([
      ["rod-a2", 2.5],
      ["rod-a4", 1.5],
    ]);
    expect(screen.queryByRole("button", { name: "Obnovit" })).toBeNull();
    expect(await screen.findByText("Položka obnovena")).not.toBeNull();
  });

  it("merges undo into a re-added variant without overwriting the new quantity", async () => {
    const user = userEvent.setup();
    renderCart();
    const add = screen.getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" });
    await user.click(add);
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    await user.click(screen.getByRole("button", { name: "Odebrat Tyč 6 mm / A2" }));
    await user.click(add);
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    await user.click(screen.getByRole("button", { name: "Obnovit" }));
    await waitFor(() => expect(lines()[0].quantity).toBe(1));
    expect(lines()).toHaveLength(1);
  });

  it("clears pending undo when the cart is cleared", async () => {
    const user = userEvent.setup();
    renderCart();
    await user.click(screen.getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    await user.click(screen.getByRole("button", { name: "Odebrat Tyč 6 mm / A2" }));
    expect(await screen.findByRole("button", { name: "Obnovit" })).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Vyprázdnit košík" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Obnovit" })).toBeNull());
    expect(lines()).toHaveLength(0);
  });

  it("forgets undo after the notification is explicitly closed", async () => {
    const user = userEvent.setup();
    renderCart();
    await user.click(screen.getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    await user.click(screen.getByRole("button", { name: "Odebrat Tyč 6 mm / A2" }));
    await screen.findByRole("button", { name: "Obnovit" });
    await user.click(screen.getByRole("button", { name: "Zavřít oznámení" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Obnovit" })).toBeNull());
    await user.click(screen.getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    expect(lines()[0].quantity).toBe(0.5);
    expect(screen.queryByRole("button", { name: "Obnovit" })).toBeNull();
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
    await user.click(await screen.findByRole("button", { name: "Odebrat Podložka 13" }));
    const undo = await screen.findByRole("button", { name: "Obnovit" });
    const next = screen.getByRole("button", { name: "Odebrat Podložka 15" });
    // DOM clicks alone bypass hit testing, even when a fixed toast covers the next row.
    expect(undo.closest('[data-scope="toast"]')).toBeNull();
    expect(next.compareDocumentPosition(undo)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await user.click(next);
    expect(screen.getAllByRole("button", { name: "Obnovit" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Obnovit" }));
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
    await user.click(screen.getByRole("button", { name: "Odebrat Tyč 6 mm / A2" }));
    await user.click(screen.getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" }));
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Přidat do košíku: Tyč 6 mm / A2" })
          .getAttribute("aria-disabled"),
      ).not.toBe("true"),
    );
    await settleBrowser();
    await user.click(screen.getByRole("button", { name: "Obnovit" }));
    await waitFor(() => expect(lines()[0].quantity).toBe(3.5));
    expect(await screen.findByText("Obnoveno 2,5 m.")).not.toBeNull();
    expect(screen.getByText(/část požadovaného množství/u)).not.toBeNull();
  });
});
