import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";

import { SiteHeader } from "@/components/site-header";
import { CartProvider } from "@/features/cart/cart-provider";

import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { renderStorefront } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";

// Menu tests supply Next's actual contexts; search navigation is outside these cases.
const unexpectedNavigation = (): never => {
  throw new Error("Unexpected search navigation in mobile menu test");
};
const router = {
  back: unexpectedNavigation,
  bfcacheId: "mobile-menu",
  forward: unexpectedNavigation,
  prefetch: unexpectedNavigation,
  push: unexpectedNavigation,
  refresh: unexpectedNavigation,
  replace: unexpectedNavigation,
};

let network: Awaited<ReturnType<typeof serveHttp>>;
const initialViewport = { height: window.innerHeight, width: window.innerWidth };

beforeEach(async () => {
  network = await serveHttp(
    () =>
      new Response("<!doctype html><title>Blog</title>", {
        headers: { "content-type": "text/html" },
      }),
  );
  browserAt(`${network.origin}/cs`);
  window.happyDOM.setViewport({ height: 844, width: 390 });
});

afterEach(async () => {
  cleanup();
  window.happyDOM.setViewport(initialViewport);
  await network.close();
});

const header = (pathname = "/cs") => (
  <AppRouterContext.Provider value={router}>
    <PathnameContext.Provider value={pathname}>
      <CartProvider storage={null}>
        <SiteHeader />
      </CartProvider>
    </PathnameContext.Provider>
  </AppRouterContext.Provider>
);

const menuTrigger = () => screen.getByRole("button", { expanded: false, name: "Otevřít navigaci" });
describe("SiteHeader mobile navigation", () => {
  it("opens one modal with catalog, account and information links, then restores focus", async () => {
    const user = userEvent.setup();
    renderStorefront(header());
    const trigger = menuTrigger();
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole("button", { name: "Zavřít navigaci" }),
      ),
    );
    expect(
      within(dialog)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual(
      expect.arrayContaining([
        "/cs/kategorie/nerezovy-spojovaci-material",
        "/cs/prihlaseni?returnTo=%2F",
        "/cs/muj-ucet",
        "/cs/oblibene",
        "/cs/kontakty",
      ]),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    // Again from the keyboard, now that the menu is loaded.
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("keeps category toggles inside the panel and closes it on navigation, including the current URL", async () => {
    const user = userEvent.setup();
    browserAt(`${network.origin}/cs/blog`);
    renderStorefront(header("/cs/blog"));
    await user.click(menuTrigger());
    const dialog = await screen.findByRole("dialog");
    const category = dialog.querySelector('a[href="/cs/kategorie/nerezovy-spojovaci-material"]');
    if (!category?.parentElement) {
      throw new Error("Missing category");
    }
    const branch = within(category.parentElement).getByRole("button");
    expect(branch.getAttribute("aria-expanded")).toBe("false");
    await user.click(branch);
    expect(branch.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("dialog")).toBe(dialog);

    await user.click(within(dialog).getByRole("link", { current: "page" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("opens the active category trail and closes on a route change", async () => {
    const user = userEvent.setup();
    const { rerender } = renderStorefront(header("/cs/kategorie/a-2-141"));
    await user.click(menuTrigger());
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("link", { current: "page" }).getAttribute("href")).toBe(
      "/cs/kategorie/a-2-141",
    );
    rerender(header("/cs/blog"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closes the menu when the viewport changes to desktop", async () => {
    const user = userEvent.setup();
    renderStorefront(header());
    await user.click(menuTrigger());
    expect(await screen.findByRole("dialog")).toBeTruthy();
    act(() => {
      window.happyDOM.setViewport({ height: 844, width: 1280 });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(menuTrigger().getAttribute("aria-expanded")).toBe("false");
  });
});
