import { cleanup, within } from "@testing-library/react";
import { act } from "react";
import type { ReactNode } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "@rstest/core";

import { publicAppRouterInstance } from "next/dist/client/components/app-router-instance";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";

import { StorefrontProviders } from "../support/storefront";

import { RouteLoading } from "@/components/route-loading";
import { CartProvider } from "@/features/cart/cart-provider";

const Providers = ({ children }: { children: ReactNode }) => (
  <StorefrontProviders>
    <AppRouterContext.Provider value={publicAppRouterInstance}>
      <PathnameContext.Provider value="/cs/vyhledavani">
        <CartProvider storage={null}>{children}</CartProvider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  </StorefrontProviders>
);

afterEach(cleanup);

describe("RouteLoading", () => {
  it("keeps the streamed fallback a frame when it hydrates, so no second search box takes the typing", async () => {
    const ui = (
      <Providers>
        <RouteLoading />
      </Providers>
    );
    const container = document.createElement("div");
    container.append(document.createRange().createContextualFragment(renderToString(ui)));
    document.body.append(container);
    const root = await act(async () => hydrateRoot(container, ui));
    expect(within(container).getByRole("status", { busy: true })).toBeTruthy();
    expect(within(container).queryByRole("combobox")).toBeNull();
    act(() => root.unmount());
    container.remove();
  });
});
