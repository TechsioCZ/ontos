import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";
import { CartProvider } from "@/features/cart/cart-provider";
import type { CartState } from "@/features/cart/cart-state";
import { CartQuoteProvider, CartRevalidation, useCartQuote } from "@/ontos/cart-revalidation";

import { browserAt, serveHttp } from "../support/http";
import { NextRouter } from "../support/router";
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
      <data data-testid="status" value={state.status} />
      <data data-testid="continue" value={String(state.canContinue)} />
      <data data-testid="amount" value={state.quote?.totals?.totalMinor ?? "unverified"} />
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

it("keeps the account revision on a reordered quote, but persists a real stock change", async () => {
  const saved = { ...cart.lines[0], unitWeightKg: 0.1, vatRate: 21 };
  const writes: number[] = [];
  let { stockCount } = saved;
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname === "/api/ontos/carts") {
      if (request.method === "POST") {
        const { expectedRevision } = await request.json();
        writes.push(expectedRevision);
        return Response.json({ revision: expectedRevision + 1 });
      }
      return Response.json({
        collection: {
          activeCartId: "default",
          carts: [{ cart: { lines: [saved], version: 3 }, id: "default", name: "Test" }],
        },
        customerAccountId: "customer",
        marketId: "50000000-0000-4000-8000-000000000001",
        revision: 7,
      });
    }
    // The quote refreshes weight last. The persisted line orders it before VAT.
    const { unitWeightKg, ...line } = saved;
    return Response.json({
      canCheckout: true,
      cart: { lines: [{ ...line, stockCount, unitWeightKg }], version: 3 },
      issues: [],
      priceChanged: false,
      totals: { netMinor: 100, shippingMinor: null, totalMinor: 121, totalVatMinor: 21 },
    });
  });
  browserAt(network.origin);
  render(
    <CartProvider accountBacked>
      <CartQuoteProvider>
        <Probe />
      </CartQuoteProvider>
    </CartProvider>,
  );
  await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121"));
  await network.idle();
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true");
  expect(writes).toEqual([]);
  stockCount -= 1;
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await waitFor(() => expect(writes).toEqual([7]));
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
  await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121"));
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true");
  try {
    mode = "hold";
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await heldArrived.promise;
    });
    // The amount stays shown, but nobody continues on it while OntOS is asked again.
    expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121");
    expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
    await act(async () => {
      // Past the old 9.75 s lifetime and the old 8 s browser timeout, with no answer: a slow owner is no failure.
      await setTimeout(10_200);
    });
    expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121");
    expect(screen.getByTestId<HTMLDataElement>("status").value).toBe("ready");
    expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
    expect(screen.queryByRole("button")).toBeNull();
  } finally {
    held.resolve(null);
  }
  await network.idle();
  // The newest check always ends in its answer.
  await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true"));
  mode = "fail";
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await network.idle();
  await screen.findByRole("button");
  expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121");
  mode = "ok";
  act(() => {
    screen.getByRole("button").click();
  });
  await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true"));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121");
}, 20_000);
it("takes the stock metadata an answer refreshed without asking OntOS about that cart again", async () => {
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    const { cart: posted }: { cart: CartState } = await request.json();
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
  render(
    <CartProvider>
      <CartQuoteProvider>
        <Probe />
      </CartQuoteProvider>
    </CartProvider>,
  );
  await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121"));
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true");
  await act(async () => {
    await setTimeout(300);
  });
  await network.idle();
  // The answer is the refreshed cart's answer: a second check would only hold the shopper back.
  expect(network.requests).toHaveLength(1);
  expect(JSON.parse(localStorage.getItem("akros-demo-cart-v3") ?? "null")).toMatchObject({
    lines: [{ stockCount: 9 }],
  });
  expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121");
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true");
});

it("checks again when the shopper returns to the tab and shows a price change as soon as OntOS answers", async () => {
  let raised = false;
  const answer = Promise.withResolvers<null>();
  const asked = Promise.withResolvers<null>();
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    const { cart: posted }: { cart: CartState } = await request.json();
    if (!raised) {
      return Response.json({
        canCheckout: true,
        cart: posted,
        issues: [],
        priceChanged: false,
        totals: { netMinor: 100, shippingMinor: null, totalMinor: 121, totalVatMinor: 21 },
      });
    }
    asked.resolve(null);
    await answer.promise;
    return Response.json({
      canCheckout: false,
      cart: { ...posted, lines: posted.lines.map((line) => ({ ...line, priceMinor: 133 })) },
      issues: [],
      priceChanged: true,
      totals: null,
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
  await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121"));
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true");
  raised = true;
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await act(async () => {
    await asked.promise;
  });
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => {
    answer.resolve(null);
    await network?.idle();
  });
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
});

it("checks again when the shopper enters the next checkout step", async () => {
  let quotes = 0;
  const held = Promise.withResolvers<null>();
  const asked = Promise.withResolvers<null>();
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname !== "/api/ontos/cart" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    const { cart: posted }: { cart: CartState } = await request.json();
    quotes += 1;
    if (quotes === 2) {
      asked.resolve(null);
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
  browserAt(`${network.origin}/cs/kosik/dodaci-udaje`);
  window.localStorage.setItem("akros-demo-cart-v3", JSON.stringify(cart));
  await act(async () => {
    render(
      <NextRouter>
        <CartProvider>
          <CartQuoteProvider>
            <Probe />
          </CartQuoteProvider>
        </CartProvider>
      </NextRouter>,
    );
  });
  await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121"));
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true");
  expect(quotes).toBe(1);
  act(() => {
    window.history.pushState(null, "", "/cs/kosik/shrnuti");
  });
  await act(async () => {
    await asked.promise;
  });
  // The recap does not offer to send on the answer read on the previous step.
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
  await act(async () => {
    held.resolve(null);
    await network?.idle();
  });
  await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true"));
  expect(quotes).toBe(2);
});
