import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { CartProvider } from "@/features/cart/cart-provider";
import type { CartState } from "@/features/cart/cart-state";
import { CartQuoteProvider, CartRevalidation, useCartQuote } from "@/ontos/cart-revalidation";
import { cs } from "@/i18n/cs";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";

const cart: CartState = {
  lines: [
    {
      imageAlt: "",
      imageSrc: "",
      minimumQuantity: 1,
      name: "Test product",
      priceMinor: 121,
      productId: "p",
      quantity: 1,
      sku: "p",
      slug: "p",
      stockCount: 10,
      unit: "ks",
    },
  ],
  version: 3,
};
const Probe = () => {
  const state = useCartQuote();
  assert.ok(state !== null);
  return (
    <>
      <output aria-label="Status">{state.status}</output>
      <output aria-label="Continue">{String(state.canContinue)}</output>
      <output aria-label="Verified amount">
        {state.quote?.totals?.totalMinor ?? "unverified"}
      </output>
    </>
  );
};
let network: Awaited<ReturnType<typeof serveHttp>> | null = null;
afterEach(async () => {
  cleanup();
  await network?.idle();
  await network?.close();
  network = null;
  localStorage.clear();
});
// STABLE answers a quote in 0.3–4.2 s. The old 9.75 s verification lifetime, refreshed every 7 s, blanked the shown
// totals to "—" whenever a refresh took longer than 2.75 s; a refresh must only ever replace them with newer ones.
it("keeps the verified amount on screen through a slow and a failed refresh, offering a retry instead of dashes", async () => {
  let mode: "fail" | "hold" | "ok" = "ok";
  const held = Promise.withResolvers<null>();
  const heldArrived = Promise.withResolvers<null>();
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    const { cart: posted }: { cart: CartState } = await request.json();
    if (mode === "fail") {
      return new Response("owner unavailable", { status: 503 });
    }
    if (mode === "hold") {
      heldArrived.resolve(null);
      await held.promise;
    }
    return Response.json({
      canCheckout: true,
      cart: posted,
      issues: [],
      priceChanged: false,
      totals: { netMinor: 100, shippingMinor: null, totalMinor: 121, totalVatMinor: 21 },
    });
  });
  browserAt(network.origin);
  localStorage.setItem("akros-demo-cart-v3", JSON.stringify(cart));
  render(
    <CartProvider>
      <CartQuoteProvider>
        <Probe />
        <CartRevalidation />
      </CartQuoteProvider>
    </CartProvider>,
  );
  await waitFor(() => expect(screen.getByLabelText("Verified amount").textContent).toBe("121"));
  try {
    mode = "hold";
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await heldArrived.promise;
      // Past the old 9.75 s lifetime and the 8 s request timeout, with no answer.
      await setTimeout(10_200);
    });
    expect(screen.getByLabelText("Verified amount").textContent).toBe("121");
    expect(screen.getByLabelText("Status").textContent).toBe("ready");
    expect(screen.getByLabelText("Continue").textContent).toBe("true");
    expect(screen.getByText(cs.cart.quote.refreshFailed)).not.toBeNull();
  } finally {
    held.resolve(null);
  }
  await network.idle();
  mode = "fail";
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await network.idle();
  await waitFor(() => expect(screen.getByText(cs.cart.quote.refreshFailed)).not.toBeNull());
  expect(screen.getByLabelText("Verified amount").textContent).toBe("121");
  mode = "ok";
  act(() => {
    screen.getByRole("button", { name: cs.cart.quote.retry }).click();
  });
  await waitFor(() => expect(screen.queryByText(cs.cart.quote.refreshFailed)).toBeNull());
  await network.idle();
  expect(screen.getByLabelText("Verified amount").textContent).toBe("121");
  expect(screen.getByText(cs.cart.quote.verified)).not.toBeNull();
}, 20_000);
it("keeps a freshly verified amount visible when the owner refresh updates stock metadata", async () => {
  const refreshArrived = Promise.withResolvers<null>();
  const releaseRefresh = Promise.withResolvers<null>();
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    const { cart: posted }: { cart: CartState } = await request.json();
    if (posted.lines[0]?.stockCount === 9) {
      refreshArrived.resolve(null);
      await releaseRefresh.promise;
    }
    return Response.json({
      canCheckout: true,
      cart: {
        ...posted,
        lines: posted.lines.map((line) => ({ ...line, stockCount: 9 })),
      },
      issues: [],
      priceChanged: false,
      totals: { netMinor: 100, shippingMinor: null, totalMinor: 121, totalVatMinor: 21 },
    });
  });
  browserAt(network.origin);
  localStorage.setItem("akros-demo-cart-v3", JSON.stringify(cart));
  try {
    render(
      <CartProvider>
        <CartQuoteProvider>
          <Probe />
        </CartQuoteProvider>
      </CartProvider>,
    );
    await waitFor(() => expect(screen.getByLabelText("Verified amount").textContent).toBe("121"));
    expect(screen.getByLabelText("Verified amount").textContent).toBe("121");
    await act(async () => {
      await refreshArrived.promise;
      await setTimeout(200);
    });
    expect(network.requests).toHaveLength(2);
    expect(await network.requests[1]?.json()).toMatchObject({
      cart: { lines: [{ stockCount: 9 }] },
    });
    expect(screen.getByLabelText("Verified amount").textContent).toBe("121");
    expect(screen.getByLabelText("Continue").textContent).toBe("true");
  } finally {
    await act(async () => {
      releaseRefresh.resolve(null);
      await network?.idle();
    });
  }
});
