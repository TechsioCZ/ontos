import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { MobileMenu } from "@/components/mobile-menu";
import { MobileNavigation } from "@/components/site-header";
import { CartNotifications } from "@/features/cart/cart-notifications";
import { CartProvider } from "@/features/cart/cart-provider";
import { FavoriteButton } from "@/features/favorites/favorite-button";
import { StorefrontProviders } from "../support/storefront";

const unexpectedNavigation = (): never => {
  throw new Error("Unexpected navigation");
};
const router = {
  back: unexpectedNavigation,
  bfcacheId: "on-demand-code",
  forward: unexpectedNavigation,
  prefetch: unexpectedNavigation,
  push: unexpectedNavigation,
  refresh: unexpectedNavigation,
  replace: unexpectedNavigation,
};
beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
});

it("opens the mobile menu at the next tap after its download failed", async () => {
  // The first download fails, as when the network drops; the second brings the real menu.
  const downloads = [null, MobileMenu];
  const loadMenu = async () => downloads.shift() ?? null;
  const user = userEvent.setup();
  render(
    <AppRouterContext.Provider value={router}>
      <StorefrontProviders>
        <CartProvider storage={null}>
          <MobileNavigation loadMenu={loadMenu} pathname="/" />
        </CartProvider>
      </StorefrontProviders>
    </AppRouterContext.Provider>,
  );
  const button = screen.getByRole("button", { name: "Otevřít navigaci" });
  await user.click(button);
  expect(downloads).toHaveLength(1);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(button.getAttribute("aria-expanded")).toBe("false");

  await user.click(button);
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(button.getAttribute("aria-expanded")).toBe("true");
});

it("saves a favorite and confirms it although the page starts without the message code", async () => {
  const user = userEvent.setup();
  render(
    <StorefrontProviders>
      <CartProvider storage={null}>
        <FavoriteButton productId="p" productName="Šroub" productSlug="sroub" variantId={null} />
        <CartNotifications />
      </CartProvider>
    </StorefrontProviders>,
  );
  const heart = screen.getByRole("button", { name: /Šroub/u });
  await waitFor(() => expect(heart).toHaveProperty("disabled", false));
  await user.click(heart);
  expect(heart.getAttribute("aria-pressed")).toBe("true");
  expect(await screen.findByText("Varianta uložena do oblíbených.")).toBeTruthy();
});
