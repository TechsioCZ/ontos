import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, rstest } from "@rstest/core";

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
    expect(within(dialog).getByText("A4 · 4 mm")).toBeTruthy();
    expect(within(dialog).getByText("25,80 Kč")).toBeTruthy();
    expect(within(dialog).getByRole("link").getAttribute("href")).toBe("/cs/kosik");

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
    expect(within(dialog).getByText("Aktuální cenu ověří košík")).toBeTruthy();
    expect(dialog.textContent).not.toContain("Kč");
  });

  it("keeps the empty preview open while crossing into it and closes after leaving", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <MiniCart />
      </CartProvider>,
    );

    const trigger = await screen.findByRole("link");
    await user.hover(trigger);
    const preview = await screen.findByRole("dialog");
    expect(within(preview).getByText("Košík je zatím prázdný.")).toBeTruthy();
    expect(
      within(preview)
        .getByRole("link", { name: /Přejít do košíku/u })
        .getAttribute("href"),
    ).toBe("/cs/kosik");
    rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.pointerLeave(trigger);
      fireEvent.pointerEnter(preview);
      await act(async () => await rstest.advanceTimersByTimeAsync(250));
      expect(screen.getByRole("dialog")).toBe(preview);
      fireEvent.pointerLeave(preview);
      await act(async () => await rstest.advanceTimersByTimeAsync(250));
    } finally {
      rstest.useRealTimers();
    }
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
