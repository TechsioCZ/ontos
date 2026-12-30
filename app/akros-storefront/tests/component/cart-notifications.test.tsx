import { renderStorefront } from "../support/storefront";
import { settleBrowser } from "../support/browser";
import { cleanup, screen, waitFor } from "@testing-library/react";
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

const ClearCart = () => {
  const { dispatch } = useCart();
  return (
    <button onClick={() => dispatch({ type: "clear" })} type="button">
      Vyprázdnit košík
    </button>
  );
};

const renderCart = (quantity = 0.5, product = item) =>
  renderStorefront(
    <StrictMode>
      <CartProvider>
        <AddToCartButton item={product} quantity={quantity} />
        <CartContent />
        <ClearCart />
        <CartNotifications />
      </CartProvider>
    </StrictMode>,
  );

const addButton = () => screen.getByRole("button", { name: /^Přidat do košíku:/u });
const lines = (): CartState["lines"] =>
  JSON.parse(localStorage.getItem("akros-demo-cart-v3") ?? "null").lines;
const removeLine = (label: string) => screen.getByRole("button", { name: `Odebrat ${label}` });
const undoButton = () => screen.getByRole("button", { name: "Obnovit" });
const cartLink = () => screen.queryByRole("link", { name: "Zobrazit košík" });
const seed = (linesToRestore: CartState["lines"]) =>
  localStorage.setItem("akros-demo-cart-v3", JSON.stringify({ lines: linesToRestore, version: 3 }));
let network: Awaited<ReturnType<typeof serveHttp>> | null = null;
const serveCart = async () => {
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
};
beforeEach(() => {
  window.localStorage.clear();
  toaster.remove();
});
afterEach(async () => {
  cleanup();
  toaster.remove();
  await network?.idle();
  await network?.close();
  network = null;
  localStorage.clear();
});

describe("cart action notifications", () => {
  it("confirms the precise variant and quantity without taking focus or stacking repeated additions", async () => {
    await serveCart();
    const user = userEvent.setup();
    renderCart();
    const add = addButton();
    await user.click(add);
    await screen.findByRole("link", { name: "Zobrazit košík" });
    expect(screen.getByText("Přidáno 0,5 m.")).toBeTruthy();
    expect(screen.getByText("Tyč 6 mm / A2", { selector: "p" })).toBeTruthy();
    expect(lines()).toMatchObject([{ quantity: 0.5, variantId: "rod-a2" }]);
    expect(cartLink()?.getAttribute("href")).toBe("/cs/kosik");
    expect(document.activeElement).toBe(add);
    await user.click(addButton());
    await settleBrowser();
    expect(lines()[0].quantity).toBe(1);
    expect(cartLink()).toBeTruthy();
  });

  it("loads the message area at the first activity, not with the page", async () => {
    renderCart();
    await settleBrowser();
    expect(document.querySelector("[data-live-announcer]")).toBeNull();
    await userEvent.setup().tab();
    await screen.findByRole("region", { name: /Oznámení/u });
    expect(cartLink()).toBeNull();
  });

  it("shows a message another component sent before the area was there", async () => {
    renderCart();
    toaster.create({ title: "Uloženo do oblíbených", type: "success" });
    await settleBrowser();
    expect(screen.queryByText("Uloženo do oblíbených")).toBeNull();
    await userEvent.setup().tab();
    expect(await screen.findByText("Uloženo do oblíbených")).toBeTruthy();
  });

  it("rejects an owner stock refusal instead of silently reducing quantity or announcing success", async () => {
    await serveCart();
    seed([{ ...item, quantity: 3 }]);
    const user = userEvent.setup();
    renderCart(1);
    await screen.findByDisplayValue("3");
    await user.click(addButton());
    await settleBrowser();
    const refusalMessage = await screen.findByRole("alert");
    expect(refusalMessage.textContent).toContain("požadované množství není skladem");
    expect(lines()[0].quantity).toBe(3);
    expect(cartLink()).toBeNull();
  });

  it("does not announce restored storage as a new addition", async () => {
    seed([{ ...item, quantity: 2 }]);
    renderCart();
    await screen.findByDisplayValue("2");
    await settleBrowser();
    expect(cartLink()).toBeNull();
  });

  it("does not confuse decimal arithmetic with a stock limit", async () => {
    await serveCart();
    const fractional = { ...item, minimumQuantity: 0.1 };
    seed([{ ...fractional, quantity: 0.1 }]);
    const user = userEvent.setup();
    renderCart(0.2, fractional);
    await screen.findByDisplayValue("0,1");
    await user.click(addButton());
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
    seed([{ ...item, quantity: 2.5 }, other]);
    const user = userEvent.setup();
    renderCart();
    await screen.findByDisplayValue("2,5");
    await user.click(removeLine("Tyč 6 mm / A2"));
    await screen.findByRole("button", { name: "Obnovit" });
    expect(lines()).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Zvýšit množství: Tyč 8 mm / A4" }));
    await user.click(undoButton());
    await waitFor(() => expect(lines()).toHaveLength(2));
    expect(lines().map((line) => [line.variantId, line.quantity])).toEqual([
      ["rod-a2", 2.5],
      ["rod-a4", 1.5],
    ]);
    expect(screen.queryByRole("button", { name: "Obnovit" })).toBeNull();
  });

  it("merges undo into a re-added variant without overwriting the new quantity", async () => {
    await serveCart();
    const user = userEvent.setup();
    seed([{ ...item, quantity: 0.5 }]);
    renderCart();
    await user.click(removeLine("Tyč 6 mm / A2"));
    await user.click(addButton());
    await settleBrowser();
    await user.click(undoButton());
    await waitFor(() => expect(lines()[0].quantity).toBe(1));
    expect(lines()).toHaveLength(1);
  });

  it("clears pending undo when the cart is cleared", async () => {
    const user = userEvent.setup();
    seed([{ ...item, quantity: 0.5 }]);
    renderCart();
    await user.click(removeLine("Tyč 6 mm / A2"));
    await screen.findByRole("button", { name: "Obnovit" });
    await user.click(screen.getByRole("button", { name: "Vyprázdnit košík" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Obnovit" })).toBeNull());
    expect(lines()).toHaveLength(0);
  });

  it("forgets undo after the notification is explicitly closed", async () => {
    await serveCart();
    const user = userEvent.setup();
    seed([{ ...item, quantity: 0.5 }]);
    renderCart();
    await user.click(removeLine("Tyč 6 mm / A2"));
    await screen.findByRole("button", { name: "Obnovit" });
    await user.click(screen.getByRole("button", { name: "Zavřít oznámení" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Obnovit" })).toBeNull());
    await user.click(addButton());
    await settleBrowser();
    expect(lines()[0].quantity).toBe(0.5);
    expect(screen.queryByRole("button", { name: "Obnovit" })).toBeNull();
  });

  it("announces and restores only the most recently removed row", async () => {
    const washer = { ...item, name: "Podložka", productId: "washer", unit: "ks" };
    const first = { ...washer, quantity: 2, variantId: "13", variantLabel: "Podložka 13" };
    const other = { ...washer, quantity: 1, variantId: "15", variantLabel: "Podložka 15" };
    seed([first, other]);
    const user = userEvent.setup();
    renderCart();
    await user.click(await waitFor(() => removeLine("Podložka 13")));
    expect(await screen.findByText(/Položka odebrána/u)).toBeTruthy();
    const next = removeLine("Podložka 15");
    await user.click(next);
    expect(screen.getByText("Položka odebrána").closest("output")?.textContent).toContain(
      "Podložka 15",
    );
    await user.click(undoButton());
    await waitFor(() => expect(lines()).toHaveLength(1));
    expect(lines()[0].variantId).toBe("15");
    expect(lines()[0].quantity).toBe(1);
  });

  it("respects stock when undoing a removal after re-adding the variant", async () => {
    await serveCart();
    seed([{ ...item, quantity: 3 }]);
    const user = userEvent.setup();
    renderCart(1);
    await screen.findByDisplayValue("3");
    await user.click(removeLine("Tyč 6 mm / A2"));
    await user.click(addButton());
    await settleBrowser();
    await user.click(undoButton());
    await waitFor(() => expect(lines()[0].quantity).toBe(3.5));
  });
});
