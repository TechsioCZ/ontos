import assert from "node:assert/strict";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";
import { publishHeaderSession } from "@/features/account/header-session";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import type { CartState } from "@/features/cart/cart-state";
import { CUSTOMER_CART_HEADER } from "@/lib/opening-quote";
import { CartQuoteProvider, useCartQuote } from "@/ontos/cart-revalidation";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { settleBrowser } from "../support/browser";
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
const CART = "/cs/kosik";
const DELIVERY = "/cs/kosik/doprava-platba";
const ADDRESS = "/cs/kosik/dodaci-udaje";
const RECAP = "/cs/kosik/shrnuti";
type Verdict = "fail" | "ok" | "refused";

const Probe = () => {
  const state = useCartQuote();
  const { dispatch } = useCart();
  assert.ok(state !== null);
  return (
    <>
      <data data-testid="continue" value={String(state.canContinue)} />
      <data data-testid="checking" value={String(state.checking)} />
      <data data-testid="error" value={state.error} />
      <button
        onClick={() => dispatch({ ...cart.lines[0], quantity: 2, type: "set-quantity" })}
        type="button"
      >
        edit
      </button>
    </>
  );
};
const canContinue = () => screen.getByTestId<HTMLDataElement>("continue").value;
const go = async (path: string) => {
  await act(async () => {
    window.history.pushState(null, "", path);
  });
};
const returnToTab = () =>
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });

let network: Awaited<ReturnType<typeof serveHttp>> | null = null;
afterEach(async () => {
  act(() => publishHeaderSession("anonymous"));
  cleanup();
  await network?.idle();
  await network?.close();
  network = null;
  localStorage.clear();
});

/** Opens the checkout at `path`; `answer` decides each check by its order (1 is the opening one). */
const open = async (path: string, answer: (check: number) => Promise<Verdict> | Verdict) => {
  publishHeaderSession("anonymous");
  const posted: CartState[] = [];
  network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    const body: { cart: CartState } = await request.json();
    posted.push(body.cart);
    const verdict = await answer(posted.length);
    if (verdict === "fail") {
      return new Response("owner unavailable", { status: 503 });
    }
    return Response.json({
      canCheckout: verdict === "ok",
      cart: body.cart,
      issues: verdict === "ok" ? [] : ["Test product: není skladem."],
      priceChanged: false,
      totals:
        verdict === "ok"
          ? { netMinor: 100, shippingMinor: null, totalMinor: 121, totalVatMinor: 21 }
          : null,
    });
  });
  browserAt(`${network.origin}${path}`);
  localStorage.setItem("akros-demo-cart-v3", JSON.stringify(cart));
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
  return posted;
};
const confirmedAfter = async (posted: CartState[], checks: number) => {
  await waitFor(() => expect(posted).toHaveLength(checks));
  await waitFor(() => expect(canContinue()).toBe("true"));
};

it("carries a confirmed cart through delivery and address, and checks it anew on the recap and the cart", async () => {
  const posted = await open(CART, () => "ok");
  await confirmedAfter(posted, 1);
  await go(DELIVERY);
  expect(canContinue()).toBe("true");
  await go(ADDRESS);
  expect(canContinue()).toBe("true");
  await settleBrowser();
  expect(posted).toHaveLength(1);
  await go(RECAP);
  await confirmedAfter(posted, 2);
  await go(ADDRESS);
  await go(CART);
  await confirmedAfter(posted, 3);
});

it("still checks an edited cart and a returning tab on the address step", async () => {
  const posted = await open(DELIVERY, () => "ok");
  await confirmedAfter(posted, 1);
  await go(ADDRESS);
  returnToTab();
  await confirmedAfter(posted, 2);
  act(() => screen.getByRole("button", { name: "edit" }).click());
  expect(canContinue()).toBe("false");
  await confirmedAfter(posted, 3);
  expect(posted[2].lines[0].quantity).toBe(2);
});

it("checks on the address step when the previous step's check was still on its way", async () => {
  const held = Promise.withResolvers<"ok">();
  const posted = await open(DELIVERY, async (check) => (check === 2 ? await held.promise : "ok"));
  try {
    await confirmedAfter(posted, 1);
    returnToTab();
    await waitFor(() => expect(posted).toHaveLength(2));
    await go(ADDRESS);
    await confirmedAfter(posted, 3);
  } finally {
    held.resolve("ok");
  }
});

it("checks on the address step when the latest check failed", async () => {
  const posted = await open(DELIVERY, (check) => (check === 2 ? "fail" : "ok"));
  await confirmedAfter(posted, 1);
  returnToTab();
  await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("error").value).not.toBe(""));
  expect(canContinue()).toBe("false");
  await go(ADDRESS);
  await confirmedAfter(posted, 3);
});

it("checks on the address step when the guest's confirmation meets a signed-in session", async () => {
  const posted = await open(DELIVERY, () => "ok");
  await confirmedAfter(posted, 1);
  act(() => publishHeaderSession("authenticated"));
  await go(ADDRESS);
  await confirmedAfter(posted, 2);
});

it.each(["authenticated", "enrollment", null] as const)(
  "does not reuse a quote for a %s session",
  async (session) => {
    const posted = await open(CART, () => "ok");
    await confirmedAfter(posted, 1);
    act(() => publishHeaderSession(session));
    await go(DELIVERY);
    await confirmedAfter(posted, 2);
    await go(ADDRESS);
    await confirmedAfter(posted, 3);
  },
);

const sentHeaders = (name: string) => network?.requests.map(({ headers }) => headers.get(name));

// The answer belongs to whoever asked, not to whoever is signed in when it arrives.
it.each([
  { asked: "anonymous", claims: [null, null, "1"], now: "authenticated" },
  { asked: "authenticated", claims: [null, "1", null], now: "anonymous" },
] as const)(
  "does not carry a check asked as $asked into a step entered as $now",
  async ({ asked, claims, now }) => {
    const held = Promise.withResolvers<"ok">();
    const posted = await open(DELIVERY, async (check) => (check === 2 ? await held.promise : "ok"));
    try {
      await confirmedAfter(posted, 1);
      act(() => publishHeaderSession(asked));
      returnToTab();
      await waitFor(() => expect(posted).toHaveLength(2));
      act(() => publishHeaderSession(now));
    } finally {
      held.resolve("ok");
    }
    await confirmedAfter(posted, 2);
    await go(ADDRESS);
    await confirmedAfter(posted, 3);
    expect(sentHeaders(CUSTOMER_CART_HEADER)).toEqual(claims);
  },
);

it("does not carry a confirmation into another market, nor back from it", async () => {
  const posted = await open(CART, () => "ok");
  await confirmedAfter(posted, 1);
  await go("/sk/kosik/doprava-platba");
  await confirmedAfter(posted, 2);
  await go(ADDRESS);
  await confirmedAfter(posted, 3);
  expect(sentHeaders(MARKET_LOCALE_HEADER)).toEqual(["cs", "sk", "cs"]);
});

it("keeps the next step blocked after a refusal until OntOS confirms the cart", async () => {
  const held = Promise.withResolvers<"ok">();
  const posted = await open(DELIVERY, async (check) => {
    if (check === 3) {
      return await held.promise;
    }
    return check === 1 ? "ok" : "refused";
  });
  try {
    await confirmedAfter(posted, 1);
    returnToTab();
    await waitFor(() => expect(posted).toHaveLength(2));
    await waitFor(() =>
      expect(screen.getByTestId<HTMLDataElement>("checking").value).toBe("false"),
    );
    expect(canContinue()).toBe("false");
    await go(ADDRESS);
    await waitFor(() => expect(posted).toHaveLength(3));
    expect(canContinue()).toBe("false");
  } finally {
    held.resolve("ok");
  }
  await confirmedAfter(posted, 3);
});
