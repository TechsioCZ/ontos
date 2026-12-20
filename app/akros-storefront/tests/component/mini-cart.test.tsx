import { setTimeout } from "node:timers/promises";

import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";

import { renderStorefront as render } from "../support/storefront";
import { CartProvider } from "@/features/cart/cart-provider";
import { MiniCart } from "@/features/cart/mini-cart";

const cartLine = {
  imageAlt: "Nerezový řetěz",
  imageSrc: "/akros/products/product-02.jpg",
  minimumQuantity: 0.5,
  name: "Nerezový řetěz",
  // Untaxed (0 %), so the gross shown equals the net and the amounts stay round.
  priceExcludingVatMinor: 1290,
  priceMinor: 1290,
  productId: "product-chain",
  quantity: 2,
  sku: "CHAIN-A4",
  slug: "nerezovy-retez",
  stockCount: 100,
  unit: "m",
  variantId: "variant-a4",
  variantLabel: "A4 · 4 mm",
  vatRate: 0,
};

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("MiniCart", () => {
  it("opens the cart destination without stealing focus", async () => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [cartLine], version: 3 }),
    );
    const user = userEvent.setup();

    render(
      <CartProvider storage={window.localStorage}>
        <MiniCart />
      </CartProvider>,
    );

    const trigger = await screen.findByRole("link");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("href")).toBe("/cs/kosik");

    await user.hover(trigger);

    const dialog = await screen.findByRole("dialog");
    expect(document.activeElement).toBe(document.body);
    expect(dialog.querySelectorAll('[data-state="known"]')).toHaveLength(1);
    expect(dialog.querySelector("a")?.getAttribute("href")).toBe("/cs/kosik");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it.each([
    { ...cartLine, priceMinor: 0 },
    { ...cartLine, cut: { cutLengthMm: 3000, pieceCount: 1 }, quantity: 3 },
  ])("does not quote a restored line without a usable price or cut quote", async (line) => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [line], version: 3 }),
    );
    const user = userEvent.setup();
    render(
      <CartProvider storage={window.localStorage}>
        <MiniCart />
      </CartProvider>,
    );
    await user.hover(await screen.findByRole("link"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelectorAll('[data-state="on-request"]')).toHaveLength(1);
    expect(dialog.querySelector('[data-state="known"]')).toBeNull();
  });

  it("provides a useful empty state", async () => {
    const user = userEvent.setup();

    render(
      <CartProvider storage={null}>
        <MiniCart />
      </CartProvider>,
    );

    const trigger = await screen.findByRole("link");
    await user.hover(trigger);

    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector('a[href="/cs/kosik"]')).not.toBeNull();
    expect(dialog.querySelector('[data-state="known"], [data-state="on-request"]')).toBeNull();
  });

  it("keeps the preview open when moving into it and closes after leaving", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <MiniCart />
      </CartProvider>,
    );

    const trigger = await screen.findByRole("link");
    await user.hover(trigger);
    const preview = await screen.findByRole("dialog");
    await user.hover(preview);
    // Crossing into the portalled panel must cancel the trigger's pending close.
    await setTimeout(250);
    expect(screen.getByRole("dialog")).toBeDefined();
    await user.unhover(preview);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("supports keyboard preview, escape, and tabbing away", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <MiniCart />
        <button type="button">Outside</button>
      </CartProvider>,
    );

    const trigger = await screen.findByRole("link");
    await user.tab();
    expect(document.activeElement).toBe(trigger);
    expect(await screen.findByRole("dialog")).not.toBeNull();
    // Zag installs the portalled Tab proxy on the next animation frame, after the dialog mounts.
    await act(async () => {
      const frame = Promise.withResolvers<number>();
      requestAnimationFrame(frame.resolve);
      await frame.promise;
    });
    await user.tab();
    expect(document.activeElement?.getAttribute("href")).toBe("/cs/kosik");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
