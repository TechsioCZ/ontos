import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, rstest } from "@rstest/core";
import type { ReactNode } from "react";
import { publishHeaderSession } from "@/features/account/header-session";
import { CartProvider, SessionCartProvider, useCart } from "@/features/cart/cart-provider";
import type { CartState } from "@/features/cart/cart-state";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";
import { CUSTOMER_CART_HEADER, FAILED_QUOTE, OPENING_QUOTE_HEADER } from "@/lib/opening-quote";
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
      <data data-testid="continue" value={String(state.canContinue)} />
      <data data-testid="amount" value={state.quote?.totals?.totalMinor ?? "unverified"} />
    </>
  );
};
const CartLines = () => {
  const { cart: current, dispatch } = useCart();
  return (
    <>
      <data
        data-testid="lines"
        value={JSON.stringify(
          current.lines.map(({ productId, quantity }) => ({ productId, quantity })),
        )}
      />
      <button
        onClick={() => dispatch({ productId: "p", quantity: 2, type: "set-quantity" })}
        type="button"
      >
        edit
      </button>
    </>
  );
};
let network: Awaited<ReturnType<typeof serveHttp>> | null = null;
afterEach(async () => {
  rstest.useRealTimers();
  cleanup();
  await network?.idle();
  await network?.close();
  network = null;
  localStorage.clear();
  sessionStorage.clear();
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

const paths = () =>
  (network?.requests ?? []).map(({ method, url }) => `${method} ${new URL(url).pathname}`);
const amount = () => screen.getByTestId<HTMLDataElement>("amount").value;
const lines = () => JSON.parse(screen.getByTestId<HTMLDataElement>("lines").value);

describe("a cart page opened by a signed-in customer", () => {
  const verdict = {
    canCheckout: true,
    cart,
    issues: [],
    priceChanged: false,
    totals: { netMinor: 100, shippingMinor: null, totalMinor: 121, totalVatMinor: 21 },
  };
  const open = async (
    second: (() => Promise<object>) | null,
    {
      answer = () => verdict,
      children,
    }: { answer?: (posted: CartState) => object; children?: ReactNode } = {},
  ) => {
    network = await serveHttp(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/ontos/account") {
        return Response.json({ account: { id: "customer" }, state: "authenticated" });
      }
      if (path === "/api/ontos/cart") {
        const { cart: posted }: { cart: CartState } = await request.json();
        return Response.json(answer(posted));
      }
      if (request.method === "POST") {
        const { expectedRevision } = await request.json();
        return Response.json({ revision: expectedRevision + 1 });
      }
      expect(request.headers.get(OPENING_QUOTE_HEADER)).not.toBeNull();
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          start: async (controller) => {
            const snapshot = {
              collection: { activeCartId: "default", carts: [{ cart, id: "default", name: "T" }] },
              customerAccountId: "customer",
              marketId: "50000000-0000-4000-8000-000000000001",
              revision: 7,
            };
            controller.enqueue(encoder.encode(`${JSON.stringify(snapshot)}\n`));
            if (second === null) {
              // Let the first line leave before the connection breaks.
              await sleep(50);
              controller.error(new Error("connection lost"));
              return;
            }
            controller.enqueue(encoder.encode(`${JSON.stringify(await second())}\n`));
            controller.close();
          },
        }),
      );
    });
    browserAt(network.origin);
    document.body.dataset.sfCartQuote = "";
    render(
      <SessionCartProvider hasPortalCookie storageScope="">
        <CartQuoteProvider>
          <CartRevalidation />
          <Probe />
          {children}
        </CartQuoteProvider>
      </SessionCartProvider>,
    );
  };

  it("shows the cart first and its verified total from the same request, and asks anew on return", async () => {
    const total = Promise.withResolvers<object>();
    await open(async () => await total.promise);
    await waitFor(() =>
      expect(screen.getByText("Ověřuji aktuální cenu a dostupnost v OntOS…")).toBeTruthy(),
    );
    expect(amount()).toBe("unverified");
    expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
    total.resolve(verdict);
    await waitFor(() => expect(amount()).toBe("121"));
    expect(paths().toSorted()).toEqual(["GET /api/ontos/account", "GET /api/ontos/carts"]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(paths()).toContain("POST /api/ontos/cart"));
  });

  it("offers a retry when the verdict failed, never a total", async () => {
    await open(async () => FAILED_QUOTE);
    await waitFor(() => expect(screen.getByRole("button", { name: "Zkusit znovu" })).toBeTruthy());
    expect(amount()).toBe("unverified");
    expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
    expect(paths()).not.toContain("POST /api/ontos/cart");
  });

  it("asks the owner itself on a retry after its answer broke off", async () => {
    await open(null);
    const retry = await screen.findByRole("button", { name: "Zkusit znovu" });
    act(() => {
      retry.click();
    });
    await waitFor(() => expect(amount()).toBe("121"));
    expect(paths()).toContain("POST /api/ontos/cart");
  });

  it("does not let the opening verdict confirm a cart edited before it arrived", async () => {
    const opening = Promise.withResolvers<object>();
    await open(async () => await opening.promise, {
      answer: (posted) => ({
        ...verdict,
        canCheckout: false,
        cart: posted,
        issues: ["Skladem je pouze 1 ks."],
        totals: null,
      }),
      children: <CartLines />,
    });
    try {
      await screen.findByText("Ověřuji aktuální cenu a dostupnost v OntOS…");
      act(() => screen.getByRole("button", { name: "edit" }).click());
      await screen.findByText("Skladem je pouze 1 ks.");
    } finally {
      opening.resolve(verdict);
    }
    await network?.idle();
    expect(amount()).toBe("unverified");
    expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
    expect(lines()).toEqual([{ productId: "p", quantity: 2 }]);
  });

  it("does not show the customer's opening verdict to the guest who follows a sign-out", async () => {
    const opening = Promise.withResolvers<object>();
    await open(async () => await opening.promise, {
      answer: (posted) => ({
        ...verdict,
        cart: posted,
        totals: { netMinor: 300, shippingMinor: null, totalMinor: 363, totalVatMinor: 63 },
      }),
      children: <CartLines />,
    });
    try {
      await screen.findByText("Ověřuji aktuální cenu a dostupnost v OntOS…");
      localStorage.setItem(
        "akros-demo-cart-v3",
        JSON.stringify({
          lines: [{ ...cart.lines[0], productId: "g", quantity: 3, sku: "g", slug: "g" }],
          version: 3,
        }),
      );
      act(() => publishHeaderSession("anonymous"));
      await waitFor(() => expect(amount()).toBe("363"));
    } finally {
      opening.resolve(verdict);
    }
    await network?.idle();
    expect(amount()).toBe("363");
    expect(lines()).toEqual([{ productId: "g", quantity: 3 }]);
    const checks = (network?.requests ?? []).filter(
      ({ url }) => new URL(url).pathname === "/api/ontos/cart",
    );
    expect(checks.map(({ headers }) => headers.get(CUSTOMER_CART_HEADER))).toEqual([null]);
  });
});

// STABLE answers a quote in 0.3–4.2 s. The old 9.75 s verification lifetime, refreshed every 7 s, blanked the shown
// totals to "—" whenever a refresh took longer than 2.75 s; a refresh must only ever replace them with newer ones.
it("asks for a guest's total as soon as the page is live, once, without asking who is signed in", async () => {
  const posted: unknown[] = [];
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname !== "/api/ontos/cart") {
      return new Response("Not needed for the total", { status: 503 });
    }
    posted.push(await request.json());
    return Response.json({
      canCheckout: true,
      cart,
      issues: [],
      priceChanged: false,
      totals: { netMinor: 100, shippingMinor: 0, totalMinor: 121, totalVatMinor: 21 },
    });
  });
  browserAt(network.origin);
  localStorage.setItem("akros-demo-cart-v3", JSON.stringify(cart));
  sessionStorage.setItem(
    "sf-checkout-v2",
    JSON.stringify({ draft: { ...createCheckoutDraft(), deliveryId: "PPL" }, version: 1 }),
  );
  document.body.dataset.sfGuest = "";
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  render(
    <SessionCartProvider hasPortalCookie={false} storageScope="">
      <CheckoutProvider>
        <CartQuoteProvider>
          <Probe />
        </CartQuoteProvider>
      </CheckoutProvider>
    </SessionCartProvider>,
  );
  // No time passes: nothing may stand between the live page and its question.
  await act(async () => await rstest.advanceTimersByTimeAsync(0));
  rstest.useRealTimers();
  await waitFor(() => expect(amount()).toBe("121"));
  expect(posted).toEqual([{ cart, deliveryId: "PPL", paymentMethodId: "" }]);
  expect(paths()).not.toContain("GET /api/ontos/account");
  expect(document.body.dataset.sfGuest).toBeUndefined();
});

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
  rstest.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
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
      await rstest.advanceTimersByTimeAsync(10_200);
    });
    expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("121");
    expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
    expect(screen.queryByRole("button")).toBeNull();
  } finally {
    rstest.useRealTimers();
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
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("false");
  expect(screen.queryByText("Ceny, množství a dostupnost byly ověřeny v OntOS.")).toBeNull();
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
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  render(
    <CartProvider>
      <CartQuoteProvider>
        <Probe />
      </CartQuoteProvider>
    </CartProvider>,
  );
  await act(async () => await rstest.advanceTimersByTimeAsync(100));
  await network.idle();
  await act(async () => await rstest.advanceTimersByTimeAsync(300));
  rstest.useRealTimers();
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
      canCheckout: true,
      cart: {
        ...posted,
        lines: posted.lines.map((line) => ({
          ...line,
          priceExcludingVatMinor: 110,
          priceMinor: 133,
        })),
      },
      issues: [],
      priceChanged: true,
      totals: { netMinor: 110, shippingMinor: null, totalMinor: 133, totalVatMinor: 23 },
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
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByTestId<HTMLDataElement>("amount").value).toBe("133");
  expect(screen.getByTestId<HTMLDataElement>("continue").value).toBe("true");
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
