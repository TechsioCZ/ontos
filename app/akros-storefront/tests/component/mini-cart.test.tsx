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
  it("shows live cart data and variant details in the popup", async () => {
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

    const trigger = await screen.findByRole("link", { name: /Košík, 1 položka/u });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("href")).toBe("/cs/kosik");

    await user.hover(trigger);

    expect(await screen.findByText("Nerezový řetěz")).not.toBeNull();
    expect(screen.getByText("A4 · 4 mm")).not.toBeNull();
    expect(screen.getByText("2 m")).not.toBeNull();
    expect(screen.getByText(/25,80\sKč/u)).not.toBeNull();
    expect(screen.queryByText("Aktuální cenu ověří košík")).toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(screen.getByRole("link", { name: /Nerezový řetěz/u }).getAttribute("href")).toBe(
      "/cs/kosik",
    );

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByText("Nerezový řetěz")).toBeNull();
    });
  });

  it("labels the piece count and the length of one cut piece separately", async () => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        lines: [{ ...cartLine, cut: { cutLengthMm: 3000, pieceCount: 1 }, quantity: 3 }],
        version: 3,
      }),
    );
    const user = userEvent.setup();
    render(
      <CartProvider storage={window.localStorage}>
        <MiniCart />
      </CartProvider>,
    );

    await user.hover(await screen.findByRole("link", { name: /Košík, 1 položka/u }));
    expect(await screen.findByText("1 díl")).not.toBeNull();
    expect(screen.getByText(/^3\s?000 mm \/ díl$/u)).not.toBeNull();
  });

  it("keeps the no-price state when a restored line has no usable price", async () => {
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [{ ...cartLine, priceMinor: 0 }], version: 3 }),
    );
    const user = userEvent.setup();
    render(
      <CartProvider storage={window.localStorage}>
        <MiniCart />
      </CartProvider>,
    );
    await user.hover(await screen.findByRole("link", { name: /Košík, 1 položka/u }));
    expect(await screen.findByText("Aktuální cenu ověří košík")).not.toBeNull();
    expect(screen.queryByText(/^0(?:,00)?\sKč$/u)).toBeNull();
  });

  it("provides a useful empty state", async () => {
    const user = userEvent.setup();

    render(
      <CartProvider storage={null}>
        <MiniCart />
      </CartProvider>,
    );

    const trigger = await screen.findByRole("link", { name: /Košík, 0 položek/u });
    await user.hover(trigger);

    expect(await screen.findByText("Košík je zatím prázdný.")).not.toBeNull();
    expect(screen.getByText("Přejít do košíku")).not.toBeNull();
  });

  it("keeps the preview open when moving into it and closes after leaving", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <MiniCart />
      </CartProvider>,
    );

    const trigger = await screen.findByRole("link", { name: /Košík, 0 položek/u });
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

    const trigger = await screen.findByRole("link", { name: /Košík, 0 položek/u });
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
    expect(document.activeElement?.textContent).toContain("Přejít do košíku");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Outside" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
