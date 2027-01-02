import assert from "node:assert/strict";
import "../support/browser";
import { setImmediate } from "node:timers/promises";
import "next/dist/client/app-bootstrap";
import { Schema } from "effect";
import { defaultAkrosParcelSettings } from "@app/merchandise-storefront-contracts/akros-shipping";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { getCurrentAppRouterState } from "next/dist/client/components/app-router-instance";
import { NextRouter, flightResponse } from "../support/router";
import { browserAt, serveHttp } from "../support/http";
import { withRetryClock } from "../support/clock";
import { renderStorefront } from "../support/storefront";

import { CartProvider } from "@/features/cart/cart-provider";
import type { CartState } from "@/features/cart/cart-state";
import { AddressStep } from "@/features/checkout/address-step";
import { CheckoutLayout } from "@/features/checkout/checkout-layout";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";
import { ReviewStep } from "@/features/checkout/review-step";
import { DeliveryPaymentStep } from "@/features/checkout/delivery-payment-step";
import { CartQuoteProvider, CartRevalidation } from "@/ontos/cart-revalidation";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";

// Shipping and payment options are read on entry, when the shopper returns to the tab (focus), on retry and again
// right before an order is sent. A shown list stays until a newer answer replaces it: STABLE answers in 0.3–4.2 s, and
// the old 9.75 s list lifetime (refreshed every 7 s) emptied step 2 into "loading" whenever a refresh took > 2.75 s.
const ppl = { id: "PPL", priceMinor: 12_900, title: "PPL" };
const dpd = { id: "DPD", priceMinor: 9900, title: "DPD" };
const billing = {
  city: "Brno",
  country: "CZ",
  firstName: "Test",
  lastName: "Customer",
  phone: "+420777123456",
  postalCode: "60200",
  street: "Test 1",
};
const steps = {
  address: { page: <AddressStep />, path: "/cs/kosik/dodaci-udaje" },
  delivery: { page: <DeliveryPaymentStep />, path: "/cs/kosik/doprava-platba" },
  summary: { page: <ReviewStep />, path: "/cs/kosik/shrnuti" },
};

/** Each shipping-list request waits for its own reply, so a test decides what every refresh returns. */
const replies = () => {
  const calls: { arrived: PromiseWithResolvers<void>; reply: PromiseWithResolvers<Response> }[] =
    [];
  let served = 0;
  const call = (index: number) =>
    (calls[index] ??= { arrived: Promise.withResolvers(), reply: Promise.withResolvers() });
  return {
    call,
    serve() {
      const current = call(served);
      served += 1;
      current.arrived.resolve();
      return current.reply.promise;
    },
  };
};

let network: Awaited<ReturnType<typeof serveHttp>>;
/** What `/api/ontos/cart` answers: the owner confirms the cart at `quotedShipping`, or reports a new goods price. */
let quoteMode: "confirmed" | "priceChanged" = "confirmed";
let quotedShipping = 12_900;
let quotedShippingFrom: number | null = null;
/** While set, `/api/ontos/cart` answers only once it resolves. */
let quoteHold: Promise<null> | null = null;
/** The next answers of `/api/ontos/orders`; afterwards an order is placed. */
let orderReplies: (() => Response | Promise<Response>)[] = [];
/** What OntOS answers when asked whether a submission was placed. */
let placementReply: () => Response = () => Response.json({ state: "not-placed" });
/** A network failure of the order call itself (no HTTP answer at all). */
const connectionLost = () => Response.redirect("http://127.0.0.1:9/lost", 307);
let shipping: ReturnType<typeof replies>;
const navigated = await flightResponse("Navigated");

beforeEach(async () => {
  shipping = replies();
  quoteMode = "confirmed";
  quotedShipping = 12_900;
  quotedShippingFrom = null;
  quoteHold = null;
  orderReplies = [];
  placementReply = () => Response.json({ state: "not-placed" });
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(
    "akros-demo-cart-v3",
    JSON.stringify({
      lines: [
        {
          imageAlt: "Šroub",
          imageSrc: "/s.jpg",
          minimumQuantity: 1,
          name: "Šroub",
          priceExcludingVatMinor: 100,
          priceMinor: 121,
          productId: "p",
          quantity: 1,
          sku: "s",
          slug: "p",
          stockCount: 100,
          unit: "ks",
          vatRate: 21,
        },
      ],
      version: 3,
    }),
  );
  sessionStorage.setItem(
    "sf-checkout-v2",
    JSON.stringify({
      draft: {
        ...createCheckoutDraft(),
        billing,
        deliveryId: "PPL",
        email: "verified@example.test",
        paymentMethodId: "CASH_ON_DELIVERY",
      },
      version: 1,
    }),
  );
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/account") {
      return Response.json({
        account: { email: "verified@example.test", id: "customer" },
        state: "authenticated",
      });
    }
    if (pathname === "/api/ontos/checkout") {
      return await shipping.serve();
    }
    if (pathname === "/api/ontos/cart") {
      const { cart }: { cart: CartState } = await request.json();
      await quoteHold;
      if (quoteMode === "priceChanged") {
        return Response.json({
          canCheckout: true,
          cart: {
            ...cart,
            lines: cart.lines.map((line) => ({
              ...line,
              priceExcludingVatMinor: 124,
              priceMinor: 150,
            })),
          },
          issues: [],
          priceChanged: cart.lines[0].priceMinor !== 150,
          totals: {
            netMinor: 13_024,
            shippingMinor: 12_900,
            totalMinor: 13_050,
            totalVatMinor: 26,
          },
        });
      }
      const [goods] = cart.lines;
      const totalMinor = goods.priceMinor + quotedShipping;
      const totalVatMinor = goods.priceMinor - (goods.priceExcludingVatMinor ?? 100);
      return Response.json({
        canCheckout: true,
        cart,
        issues: [],
        priceChanged: false,
        totals: {
          netMinor: totalMinor - totalVatMinor,
          shippingFromMinor: quotedShippingFrom ?? undefined,
          shippingMinor: quotedShipping,
          totalMinor,
          totalVatMinor,
        },
      });
    }
    if (pathname === "/api/ontos/orders/placement") {
      return placementReply();
    }
    if (pathname === "/api/ontos/orders") {
      return await (orderReplies.shift()?.() ??
        Response.json({
          orderId: "order-1",
          orderNumber: "OBJ-1",
          outcome: "PLACED",
          totalMinor: 13_021,
          totalVatMinor: 21,
        }));
    }
    return navigated.clone();
  });
});

afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});

/** `withQuotePanel` adds the owner's cart verification panel, as on the deployed checkout pages. */
const openCheckout = async (step: keyof typeof steps, withQuotePanel = false) => {
  browserAt(`${network.origin}${steps[step].path}`);
  await act(async () => {
    renderStorefront(
      <NextRouter>
        <CartProvider>
          <CheckoutProvider>
            {withQuotePanel || step === "delivery" ? (
              <CartQuoteProvider>
                {withQuotePanel && <CartRevalidation />}
                <CheckoutLayout>{steps[step].page}</CheckoutLayout>
              </CartQuoteProvider>
            ) : (
              <CheckoutLayout>{steps[step].page}</CheckoutLayout>
            )}
          </CheckoutProvider>
        </CartProvider>
      </NextRouter>,
    );
  });
};

const route = () => getCurrentAppRouterState()?.canonicalUrl;
const pathsOf = (filter: (pathname: string) => boolean) =>
  network.requests
    // Link prefetches are not navigations; only router pushes and replaces are.
    .filter((request) => request.headers.get("next-router-prefetch") === null)
    .map((request) => new URL(request.url).pathname)
    .filter(filter);
const navigations = () => pathsOf((pathname) => !pathname.startsWith("/api/"));
const orderCalls = () =>
  pathsOf((pathname) => pathname === "/api/ontos/cart" || pathname === "/api/ontos/orders");
const savedDraft = () => JSON.parse(sessionStorage.getItem("sf-checkout-v2") ?? "null").draft;
const stepHeading = (step: keyof typeof steps) =>
  document.querySelector(`#${step === "summary" ? "review" : step}-title`);
const paymentMethods = [
  {
    id: "CASH_ON_DELIVERY",
    priceMinor: 0,
    shippingMethodIds: ["PPL", "DPD"],
    title: "Dobírka (platba při převzetí)",
  },
];
const methodsPage = (shippingMethods: (typeof ppl)[]) =>
  Response.json({ paymentMethods, shippingMethods });
const button = (selector: string) => {
  const control = document.querySelector<HTMLButtonElement>(selector);
  assert.ok(control);
  return control;
};
const submitButton = () => button('[data-sf-checkout-review] button[type="submit"]');
const retryMethods = () =>
  button('#methods-failed button, [data-sf-checkout-body] [role="alert"] button');
/** Refreshes the way a returning customer does: the window regains focus. */
const refocus = () => act(async () => window.dispatchEvent(new Event("focus")));

const continueButton = () =>
  document.querySelector<HTMLButtonElement>('button[data-sf-checkout-action][type="submit"]');
const continueReasons = () =>
  (continueButton()?.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter((id) => id !== "")
    .map((id) => {
      const element = document.querySelector(`#${id}`);
      expect(element?.getAttribute("aria-live")).toBe("polite");
      return element?.textContent;
    });
/** Yields real I/O turns (virtual timers stand still) until the continue action is enabled or the turns run out. */
const untilEnabled = async (turns: number): Promise<void> => {
  if (turns === 0 || continueButton()?.disabled !== true) {
    return;
  }
  await act(async () => await setImmediate());
  await untilEnabled(turns - 1);
};
const carrier = () => document.querySelector('input[name="delivery"][value="PPL"]');
/** Virtual time only; real HTTP keeps running between timer advances. */
const passExpiry = () => {
  const elapsed = Promise.withResolvers<undefined>();
  setTimeout(elapsed.resolve, 10_000);
  return elapsed.promise;
};

describe("checkout shipping-method expiry", () => {
  it.each(["address", "summary"] as const)(
    "keeps the %s step and its draft while an expired list's refresh is in flight and then fails",
    async (step: keyof typeof steps) => {
      shipping.call(0).reply.resolve(methodsPage([ppl]));
      await openCheckout(step);
      await network.idle();
      expect(stepHeading(step)).not.toBeNull();
      await withRetryClock(async () => {
        await passExpiry();
        await refocus();
        await shipping.call(1).arrived.promise;
        // The list has expired and nothing fresh has arrived: the step must not fall back.
        expect(stepHeading(step)).not.toBeNull();
        expect(route()).toBe(steps[step].path);
        shipping.call(1).reply.resolve(new Response(null, { status: 503 }));
        await network.idle();
        expect(stepHeading(step)).not.toBeNull();
        expect(route()).toBe(steps[step].path);
        expect(navigations()).toEqual([]);
        expect(savedDraft()).toMatchObject({ billing, deliveryId: "PPL" });
      });
    },
  );

  it("checks the options with OntOS again when the order is sent, refusing while OntOS cannot answer", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary");
    await network.idle();
    shipping.call(1).reply.resolve(new Response(null, { status: 503 }));
    await act(async () => submitButton().click());
    await network.idle();
    expect(screen.getByRole("alert")).toBeTruthy();
    // The cart check runs beside the options check and stores nothing; no order is sent.
    expect(orderCalls()).toEqual(["/api/ontos/cart"]);
    expect(sessionStorage.getItem("akros-ontos-pending:default")).toBeNull();
    expect(route()).toBe(steps.summary.path);

    shipping.call(2).reply.resolve(methodsPage([ppl]));
    await act(async () => submitButton().click());
    await network.idle();
    expect(pathsOf((pathname) => pathname === "/api/ontos/checkout")).toHaveLength(3);
    expect(orderCalls()).toEqual(["/api/ontos/cart", "/api/ontos/cart", "/api/ontos/orders"]);
    const order = network.requests.find(
      (request) => new URL(request.url).pathname === "/api/ontos/orders",
    );
    if (order === undefined) {
      throw new Error("Expected an order request after confirming the shipping method");
    }
    expect(JSON.parse(await order.text()).draft.deliveryId).toBe("PPL");
    await waitFor(() => expect(route()).toBe("/cs/potvrzeni-objednavky?order=order-1"));
  });

  it("sends the customer back to delivery when a successful refresh no longer offers the chosen method", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary");
    await network.idle();
    expect(navigations()).toEqual([]);
    shipping.call(1).reply.resolve(methodsPage([dpd]));
    await refocus();
    await waitFor(() => expect(route()).toBe("/cs/kosik/doprava-platba"));
    await network.idle();
    expect(navigations()).toEqual(["/cs/kosik/doprava-platba"]);
    expect(savedDraft()).toMatchObject({ billing });
  });

  it("holds a deep link until the first list loads, showing why it waits when loading fails", async () => {
    shipping.call(0).reply.resolve(new Response(null, { status: 503 }));
    await openCheckout("summary");
    await network.idle();
    expect(stepHeading("summary")).toBeNull();
    await waitFor(retryMethods);
    expect(route()).toBe(steps.summary.path);
    expect(navigations()).toEqual([]);

    shipping.call(1).reply.resolve(methodsPage([ppl]));
    await act(async () => retryMethods().click());
    await network.idle();
    expect(stepHeading("summary")).not.toBeNull();
    expect(route()).toBe(steps.summary.path);
    expect(navigations()).toEqual([]);
  });
});

describe("step 2 shipping and payment options", () => {
  it("describes the blocked action during loading and keeps options through a slow refresh", async () => {
    await openCheckout("delivery");
    await shipping.call(0).arrived.promise;
    await waitFor(() =>
      expect(continueReasons()).toEqual(
        expect.arrayContaining([
          "Načítám způsoby dopravy z OntOS…",
          "Načítám způsoby platby z OntOS…",
        ]),
      ),
    );
    expect(continueButton()?.disabled).toBe(true);
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await network.idle();
    await waitFor(() => expect(continueButton()?.disabled).toBe(false));

    await withRetryClock(async () => {
      await passExpiry();
      await refocus();
      await shipping.call(1).arrived.promise;
      // The refresh has not answered 10 s after the list arrived: the shown options stay usable once the cart, which
      // the return to the tab checks again too, is confirmed.
      expect(carrier()).not.toBeNull();
      await untilEnabled(500);
      expect(continueButton()?.disabled).toBe(false);
      shipping.call(1).reply.resolve(new Response(null, { status: 503 }));
      await network.idle();
    });
    // A failed refresh says so and offers a retry, without taking the options away.
    expect(carrier()).not.toBeNull();
    await waitFor(retryMethods);
    shipping.call(2).reply.resolve(methodsPage([ppl]));
    await act(async () => retryMethods().click());
    await network.idle();
    expect(carrier()).not.toBeNull();
  });

  it("shows a failed first load as a failure with a working retry, and an empty offer as empty", async () => {
    shipping.call(0).reply.resolve(new Response(null, { status: 503 }));
    await openCheckout("delivery");
    await network.idle();
    await waitFor(retryMethods);
    expect(continueButton()?.disabled).toBe(true);
    expect(continueReasons().join(" ")).toContain(
      "Možnosti dopravy a platby nyní nelze ověřit v OntOS.",
    );

    shipping.call(1).reply.resolve(methodsPage([]));
    await act(async () => retryMethods().click());
    await network.idle();
    expect(screen.getByRole<HTMLInputElement>("radio").value).toBe("CASH_ON_DELIVERY");
    expect(continueButton()?.disabled).toBe(true);
    expect(continueReasons().join(" ")).toContain("nenabízí žádnou dopravu");
  });
});

const orderPosts = () =>
  network.requests.filter((request) => new URL(request.url).pathname === "/api/ontos/orders");
const plain = (element: Element | null) => element?.textContent?.replaceAll("\u00A0", " ");
/** The recap shows the raised price (121 → 150 hellers) and total; the next submit, reading list `read`, orders at it. */
const expectRaisedThenOrder = async (read: number) => {
  await waitFor(() => expect(submitButton().disabled).toBe(false));
  expect(plain(document.querySelector("[data-sf-price-rise]"))).toBe(
    "Cena se zvýšila z 1,21 Kč na 1,50 Kč za 1 ks.",
  );
  expect(plain(document.querySelector("[data-sf-checkout-review] dl"))).toContain("130,50 Kč");
  shipping.call(read).reply.resolve(methodsPage([ppl]));
  await act(async () => submitButton().click());
  await network.idle();
  const last = JSON.parse((await orderPosts().at(-1)?.clone().text()) ?? "null");
  expect(last.terms.totalMinor).toBe(13_050);
  expect(last.cart.lines[0].priceExcludingVatMinor).toBe(124);
  await waitFor(() => expect(route()).toBe("/cs/potvrzeni-objednavky?order=order-1"));
};
const shippingChange = () => document.querySelector("[data-sf-checkout-terms-change]");
const submitDisabled = () => submitButton().disabled;
const pendingKey = "akros-ontos-pending:default";
const confirmButton = () =>
  document.querySelector<HTMLButtonElement>(
    "[data-sf-checkout-body] section[aria-label]:has(> h1) > button",
  );
const estimateText = () => document.querySelector("[data-sf-toptrans-estimate]")?.textContent;

describe("TOPTRANS freight terms", () => {
  const estimate = { fromMinor: 24_000, id: "TOPTRANS", priceMinor: 0, title: "Toptrans" };
  const freightPage = (offer: typeof ppl & { fromMinor?: number } = estimate) =>
    Response.json({
      parcelTariffs: defaultAkrosParcelSettings,
      paymentMethods: [
        { ...paymentMethods[0], priceMinor: 4000, shippingMethodIds: ["PPL", "TOPTRANS"] },
        { id: "ONLINE_GATEWAY", priceMinor: 0, shippingMethodIds: ["PPL"], title: "Comgate" },
      ],
      shippingMethods: [ppl, offer],
    });
  const startReview = async () => {
    const cart: CartState = JSON.parse(localStorage.getItem("akros-demo-cart-v3") ?? "null");
    localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({
        ...cart,
        lines: [
          { ...cart.lines[0], priceExcludingVatMinor: 300_000, priceMinor: 363_000, vatRate: 21 },
        ],
      }),
    );
    sessionStorage.setItem(
      "sf-checkout-v2",
      JSON.stringify({ draft: { ...savedDraft(), deliveryId: estimate.id }, version: 1 }),
    );
    quotedShipping = 0;
    quotedShippingFrom = estimate.fromMinor;
    shipping.call(0).reply.resolve(freightPage());
    await openCheckout("summary", true);
    await waitFor(() => expect(submitDisabled()).toBe(false));
  };

  it("drops Comgate, shows provisional freight with COD included and clears it on return to PPL", async () => {
    shipping.call(0).reply.resolve(freightPage());
    await openCheckout("delivery");
    const user = userEvent.setup();
    const gateway = await screen.findByRole("radio", { name: /Platba kartou/u });
    await user.click(gateway);
    expect(savedDraft().paymentMethodId).toBe("ONLINE_GATEWAY");
    const freight = screen.getByRole("radio", { name: /Toptrans/u });
    const price = freight
      .closest("[data-sf-checkout-method]")
      ?.querySelector<HTMLElement>("[data-sf-checkout-method-price]");
    expect(price?.textContent).toBe("od 240 Kč");
    quotedShipping = 0;
    quotedShippingFrom = estimate.fromMinor;
    await user.click(freight);
    expect(savedDraft().paymentMethodId).toBe("");
    expect(screen.queryByRole("radio", { name: /Platba kartou/u })).toBeNull();
    expect(continueButton()?.disabled).toBe(true);
    const cod = screen.getByRole("radio", { name: /Dobírka/u });
    expect(screen.queryByText("40 Kč")).toBeNull();
    await user.click(cod);
    await waitFor(() => expect(continueButton()?.disabled).toBe(false));
    expect(estimateText()).toContain("od 240 Kč");
    const summary = screen.getByRole("complementary", { name: "Shrnutí" });
    expect(summary?.textContent).toContain("potvrdíme dodatečně");
    expect(summary?.textContent).not.toContain("Celkem s DPH");
    quotedShipping = 13_000;
    quotedShippingFrom = null;
    await user.click(screen.getByRole("radio", { name: /PPL/u }));
    expect(estimateText()).toBeUndefined();
    await waitFor(() => expect(continueButton()?.disabled).toBe(false));
    expect(screen.getByRole("radio", { name: /Platba kartou/u })).toHaveProperty("checked", false);
    expect(summary?.textContent).not.toContain("potvrdíme dodatečně");
  });

  it("submits only the goods subtotal and the freight estimate, replaying an uncertain request unchanged", async () => {
    await startReview();
    expect(estimateText()).toContain("od 240 Kč");
    const review = document.querySelector("[data-sf-checkout-review]");
    expect(review?.textContent).toContain("potvrdíme dodatečně");
    expect(review?.textContent).not.toContain("Zdarma");
    expect(review?.textContent).not.toContain("Celková cena s DPH");
    orderReplies = [() => new Response(null, { status: 502 })];
    shipping.call(1).reply.resolve(freightPage());
    await act(async () => submitButton().click());
    await network.idle();
    await act(async () => confirmButton()?.click());
    await network.idle();
    const bodies = await Promise.all(orderPosts().map(async (post) => await post.text()));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[0]).terms).toEqual({
      paymentMinor: 0,
      shippingFromMinor: 24_000,
      shippingMinor: 0,
      totalMinor: 363_000,
    });
  });

  it("stops a stale unsent request when the last cart check changes only the estimate", async () => {
    await startReview();
    quotedShippingFrom = 25_000;
    const revised = { ...estimate, fromMinor: quotedShippingFrom };
    shipping.call(1).reply.resolve(freightPage());
    shipping.call(2).reply.resolve(freightPage(revised));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toHaveLength(0);
    expect(shippingChange()?.textContent).toContain("od 240 Kč → od 250 Kč");
    const pending = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
    expect(pending.sent).toBe(false);
    await act(async () => button("[data-sf-checkout-terms-change] button").click());
    shipping.call(3).reply.resolve(freightPage(revised));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toHaveLength(1);
    const order = JSON.parse(await orderPosts()[0].text());
    expect(order.clientRequestId).not.toBe(pending.clientRequestId);
    expect(order.terms.shippingFromMinor).toBe(25_000);
  });

  it("requires reacceptance when only the estimate changes, then replaces it with one confirmed charge", async () => {
    await startReview();
    quotedShippingFrom = 25_000;
    shipping.call(1).reply.resolve(freightPage({ ...estimate, fromMinor: quotedShippingFrom }));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toHaveLength(0);
    expect(shippingChange()?.textContent).toContain("od 240 Kč → od 250 Kč");
    expect(submitDisabled()).toBe(true);
    await act(async () => button("[data-sf-checkout-terms-change] button").click());
    const confirmed = { id: estimate.id, priceMinor: 36_000, title: estimate.title };
    quotedShippingFrom = null;
    quotedShipping = confirmed.priceMinor;
    shipping.call(2).reply.resolve(freightPage(confirmed));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toHaveLength(0);
    expect(shippingChange()?.textContent).toContain("od 250 Kč → 360");
    expect(estimateText()).toBeUndefined();
    await act(async () => button("[data-sf-checkout-terms-change] button").click());
    expect(document.querySelector("[data-sf-checkout-review]")?.textContent).not.toContain(
      "potvrdíme dodatečně",
    );
    shipping.call(3).reply.resolve(freightPage(confirmed));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toHaveLength(1);
    expect(JSON.parse(await orderPosts()[0].text()).terms).toEqual({
      paymentMinor: 0,
      shippingMinor: 36_000,
      totalMinor: 399_000,
    });
  });
});

describe("recap terms", () => {
  const raised = { ...ppl, priceMinor: 14_900 };

  it("shows a raised shipping price found right before sending and sends nothing until the shopper accepts it", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary", true);
    await waitFor(() => expect(submitDisabled()).toBe(false));
    // Staff raise PPL from 129 Kč to 149 Kč while the recap is open; the pre-send read finds it.
    quotedShipping = 14_900;
    shipping.call(1).reply.resolve(methodsPage([raised]));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toEqual([]);
    await waitFor(() => expect(shippingChange()).not.toBeNull());
    expect(submitDisabled()).toBe(true);

    await act(async () => button("[data-sf-checkout-terms-change] button").click());
    expect(shippingChange()).toBeNull();
    await waitFor(() => expect(submitDisabled()).toBe(false));
    shipping.call(2).reply.resolve(methodsPage([raised]));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toHaveLength(1);
    // The order carries the accepted terms and the owner's total the recap showed (121 + 14 900).
    expect(JSON.parse(await (orderPosts()[0]?.text() ?? "null")).terms).toEqual({
      paymentMinor: 0,
      shippingMinor: 14_900,
      totalMinor: 15_021,
    });
    await waitFor(() => expect(route()).toBe("/cs/potvrzeni-objednavky?order=order-1"));
  });

  it("says the chosen shipping is no longer offered when the pre-send read drops it, and goes back to choose", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary");
    await network.idle();
    shipping.call(1).reply.resolve(methodsPage([dpd]));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toEqual([]);
    await waitFor(() => expect(route()).toBe("/cs/kosik/doprava-platba"));
  });

  it("sends no order at a price that changed right before sending, shows the new one and sends the next submit at it", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary", true);
    await waitFor(() => expect(submitDisabled()).toBe(false));

    quoteMode = "priceChanged";
    shipping.call(1).reply.resolve(methodsPage([ppl]));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toEqual([]);
    await expectRaisedThenOrder(2);
    expect(orderPosts()).toHaveLength(1);
  });

  it("replays a sent order whose answer was lost and ends on that one order, although the price changed since", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary", true);
    await waitFor(() => expect(submitDisabled()).toBe(false));
    orderReplies = [
      () => new Response(null, { status: 502 }),
      () =>
        Response.json({
          orderId: "order-1",
          orderNumber: "OBJ-1",
          outcome: "REPLAYED",
          totalMinor: 13_021,
          totalVatMinor: 21,
        }),
    ];
    shipping.call(1).reply.resolve(methodsPage([ppl]));
    await act(async () => submitButton().click());
    await network.idle();
    // The shipping price rises before the shopper confirms the uncertain order.
    shipping.call(2).reply.resolve(methodsPage([raised]));
    await refocus();
    await network.idle();
    await act(async () =>
      button("[data-sf-checkout-body] section[aria-label]:has(> h1) > button").click(),
    );
    await network.idle();
    const [first, second] = await Promise.all(orderPosts().map(async (post) => await post.text()));
    expect(orderPosts()).toHaveLength(2);
    expect(second).toBe(first);
    await waitFor(() => expect(route()).toBe("/cs/potvrzeni-objednavky?order=order-1"));
  });

  it("takes an owner refusal of the shown shipping price to the new terms, then places one order under a new request", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary", true);
    await waitFor(() => expect(submitDisabled()).toBe(false));
    orderReplies = [
      () =>
        Response.json(
          { issues: [{ code: "SHIPPING_PRICE_CHANGED", currentUnitPriceMinor: 14_900 }] },
          { status: 409 },
        ),
    ];
    // The owner changed the price after the pre-send read: it still says 129 Kč, the owner refuses.
    shipping.call(1).reply.resolve(methodsPage([ppl]));
    shipping.call(2).reply.resolve(methodsPage([raised]));
    quotedShipping = 14_900;
    await act(async () => submitButton().click());
    await network.idle();
    await waitFor(() => expect(shippingChange()).not.toBeNull());
    expect(submitDisabled()).toBe(true);
    await act(async () => button("[data-sf-checkout-terms-change] button").click());
    shipping.call(3).reply.resolve(methodsPage([raised]));
    await waitFor(() => expect(submitDisabled()).toBe(false));
    await act(async () => submitButton().click());
    await network.idle();
    const bodies = await Promise.all(
      orderPosts().map(async (post) => JSON.parse(await post.text())),
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[1].clientRequestId).not.toBe(bodies[0].clientRequestId);
    expect(bodies.map((body) => body.terms.shippingMinor)).toEqual([12_900, 14_900]);
    await waitFor(() => expect(route()).toBe("/cs/potvrzeni-objednavky?order=order-1"));
  });

  it("shows the new goods price when the owner refuses the order for it, and sends the next submit at it", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary", true);
    await waitFor(() => expect(submitDisabled()).toBe(false));
    orderReplies = [
      () => {
        // The cart check before sending confirmed; the goods price changed before the order arrived.
        quoteMode = "priceChanged";
        return Response.json(
          { issues: [{ code: "PRICE_CHANGED", productId: "p" }] },
          { status: 409 },
        );
      },
    ];
    shipping.call(1).reply.resolve(methodsPage([ppl]));
    shipping.call(2).reply.resolve(methodsPage([ppl]));
    await act(async () => submitButton().click());
    await network.idle();
    expect(orderPosts()).toHaveLength(1);
    await expectRaisedThenOrder(3);
    expect(orderPosts()).toHaveLength(2);
  });
});

const placementQuestions = () =>
  network.requests.filter(
    (request) => new URL(request.url).pathname === "/api/ontos/orders/placement",
  );
const savedSchema = Schema.fromJsonString(
  Schema.Struct({ body: Schema.String, clientRequestId: Schema.String }),
);

/** The first send's answer is lost; its saved bytes then become a request saved before a format change. */
const sendAndLoseTheAnswer = async () => {
  shipping.call(0).reply.resolve(methodsPage([ppl]));
  await openCheckout("summary");
  await network.idle();
  orderReplies = [
    () => new Response(null, { status: 502 }),
    () => Response.json({ message: "Neplatné dodací údaje." }, { status: 400 }),
  ];
  shipping.call(1).reply.resolve(methodsPage([ppl]));
  await act(async () => submitButton().click());
  await network.idle();
  expect(confirmButton()).not.toBeNull();
  const stored = sessionStorage.getItem(pendingKey) ?? "null";
  const saved = Schema.decodeUnknownSync(savedSchema)(stored);
  const { terms: _terms, ...oldFormat } = JSON.parse(saved.body);
  sessionStorage.setItem(
    pendingKey,
    JSON.stringify({ ...JSON.parse(stored), body: JSON.stringify(oldFormat) }),
  );
  return saved.clientRequestId;
};

describe("verifying a saved order request today's route no longer accepts", () => {
  it("ends on the confirmation of the order OntOS placed for that submission", async () => {
    const clientRequestId = await sendAndLoseTheAnswer();
    placementReply = () =>
      Response.json({ orderId: "order-7", orderNumber: "OBJ-7", state: "placed" });
    await act(async () => confirmButton()?.click());
    await network.idle();
    expect(JSON.parse(await (placementQuestions()[0]?.text() ?? "null"))).toEqual({
      clientRequestId,
    });
    await waitFor(() => expect(route()).toBe("/cs/potvrzeni-objednavky?order=order-7"));
    expect(sessionStorage.getItem(pendingKey)).toBe("null");
    expect(orderPosts()).toHaveLength(2);
  });

  it("releases the submission when OntOS placed nothing, and the next order is a new request", async () => {
    const clientRequestId = await sendAndLoseTheAnswer();
    await act(async () => confirmButton()?.click());
    await network.idle();
    expect(confirmButton()).toBeNull();
    expect(sessionStorage.getItem(pendingKey)).toBe("null");
    shipping.call(2).reply.resolve(methodsPage([ppl]));
    await waitFor(() => expect(submitDisabled()).toBe(false));
    await act(async () => submitButton().click());
    await network.idle();
    const placedBody = JSON.parse(await (orderPosts()[2]?.text() ?? "null"));
    expect(placedBody.clientRequestId).not.toBe(clientRequestId);
    await waitFor(() => expect(route()).toBe("/cs/potvrzeni-objednavky?order=order-1"));
  });

  it("stays unconfirmed with its retry when OntOS cannot answer", async () => {
    await sendAndLoseTheAnswer();
    const saved = sessionStorage.getItem(pendingKey);
    placementReply = () => new Response(null, { status: 503 });
    await act(async () => confirmButton()?.click());
    await network.idle();
    expect(confirmButton()).not.toBeNull();
    expect(sessionStorage.getItem(pendingKey)).toBe(saved);
  });
});

describe("an order this page is sending", () => {
  it("shows only the sending state while OntOS takes its time, then opens the confirmation without a step flip", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary", true);
    await waitFor(() => expect(submitDisabled()).toBe(false));
    const answer = Promise.withResolvers<Response>();
    const arrived = Promise.withResolvers<null>();
    orderReplies = [
      async () => {
        arrived.resolve(null);
        return await answer.promise;
      },
    ];
    shipping.call(1).reply.resolve(methodsPage([ppl]));
    try {
      await act(async () => submitButton().click());
      await arrived.promise;
      rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await act(async () => await rstest.advanceTimersByTimeAsync(1500));
      expect(confirmButton()).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(continueButton()?.disabled).toBe(true);
      expect(stepHeading("summary")).not.toBeNull();
      expect(JSON.parse(sessionStorage.getItem(pendingKey) ?? "null").sent).toBe(true);
    } finally {
      rstest.useRealTimers();
      answer.resolve(
        Response.json({
          orderId: "order-1",
          orderNumber: "OBJ-1",
          outcome: "PLACED",
          totalMinor: 13_021,
          totalVatMinor: 21,
        }),
      );
    }
    expect(confirmButton()).toBeNull();
    await waitFor(() => expect(route()).toBe("/cs/potvrzeni-objednavky?order=order-1"));
  });

  it("offers to verify the order only once the send ended without an answer", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary", true);
    await waitFor(() => expect(submitDisabled()).toBe(false));
    orderReplies = [connectionLost];
    shipping.call(1).reply.resolve(methodsPage([ppl]));
    await act(async () => submitButton().click());
    await network.idle();
    await waitFor(() => expect(confirmButton()).not.toBeNull());
  });

  it("continues to the confirmation, which opens the gateway, of an unpaid online order OntOS settled the lost submission with", async () => {
    await sendAndLoseTheAnswer();
    placementReply = () =>
      Response.json({
        orderId: "order-7",
        orderNumber: "OBJ-7",
        paymentRedirectUrl: "/cs/platba/mock?token=signed",
        state: "placed",
      });
    await act(async () => confirmButton()?.click());
    await network.idle();
    await waitFor(() =>
      expect(route()).toBe("/cs/potvrzeni-objednavky?order=order-7&payment=signed"),
    );
    expect(sessionStorage.getItem(pendingKey)).toBe("null");
  });
});

describe("review submission", () => {
  it("blocks submission while a changed cart is re-quoted", async () => {
    shipping.call(0).reply.resolve(methodsPage([ppl]));
    await openCheckout("summary", true);
    await network.idle();
    const recap = document.querySelector('[aria-labelledby="review-title"]');
    assert.ok(recap);
    const amounts = recap.querySelector("dl");
    await waitFor(() => expect(submitButton()).toHaveProperty("disabled", false));
    const held = Promise.withResolvers<null>();
    quoteHold = held.promise;
    quotedShipping = 13_900;
    const user = userEvent.setup();
    const quantity = screen.getByRole("spinbutton");
    await user.clear(quantity);
    await user.type(quantity, "2{Enter}");
    try {
      await waitFor(() => expect(amounts?.getAttribute("aria-busy")).toBe("true"));
      expect(submitButton()).toHaveProperty("disabled", true);
    } finally {
      held.resolve(null);
    }
    await network.idle();
    await waitFor(() => expect(amounts?.getAttribute("aria-busy")).toBe("false"));
    expect(amounts?.getAttribute("aria-busy")).toBe("false");
    expect(submitButton()).toHaveProperty("disabled", false);
  });

  it.each([
    ["/cs/platba/mock?token=signed.session", "signed.session"],
    ["/cs/potvrzeni-objednavky?order=order-1&payment=comgate", "comgate"],
  ])(
    "lands an online-payment order on its confirmation, which carries the session of %s once",
    async (paymentRedirectUrl, session) => {
      orderReplies = [
        () =>
          Response.json({
            orderId: "order-1",
            orderNumber: "OBJ-1",
            outcome: "PLACED",
            paymentRedirectUrl,
            totalMinor: 13_021,
            totalVatMinor: 21,
          }),
      ];
      shipping.call(0).reply.resolve(methodsPage([ppl]));
      await openCheckout("summary");
      await network.idle();
      shipping.call(1).reply.resolve(methodsPage([ppl]));
      await act(async () => submitButton().click());
      await network.idle();
      // The gateway is opened from the confirmation: Back and "cancel" return there, never to the emptied cart.
      await waitFor(() =>
        expect(route()).toBe(`/cs/potvrzeni-objednavky?order=order-1&payment=${session}`),
      );
      expect(navigations()).not.toContain("/cs/platba/mock");
    },
  );
});
