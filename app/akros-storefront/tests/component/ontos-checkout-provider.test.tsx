import { parseStoredCart } from "@/features/cart/cart-storage";
import { settleBrowser } from "../support/browser";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { CheckoutProvider, useCheckout } from "@/features/checkout/checkout-provider";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";
import type { CheckoutDraft } from "@/features/checkout/checkout-state";
import type { CartLine } from "@/features/cart/cart-state";
import { createCartCollection } from "@/features/cart/cart-collection";
import { CheckoutLayout } from "@/features/checkout/checkout-layout";
import { DeliveryPaymentStep } from "@/features/checkout/delivery-payment-step";
import { AddressStep } from "@/features/checkout/address-step";
import { cartLineKey } from "@/features/cart/cart-state";
import { ReviewStep } from "@/features/checkout/review-step";
import { CartQuoteProvider } from "@/ontos/cart-revalidation";

import { NextRouter } from "../support/router";
import { renderStorefront as render } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";

let network: Awaited<ReturnType<typeof serveHttp>>;
let disconnectUrl: string;

// The order endpoint accepts the request, then redirects to a closed loopback endpoint.
// Checkout sees a native fetch rejection, not a substituted fetch implementation.
const startNetwork = async (answer: Parameters<typeof serveHttp>[0]) => {
  const unavailable = await serveHttp(() => new Response(null));
  await unavailable.close();
  disconnectUrl = `${unavailable.origin}/lost-response`;
  network = await serveHttp(answer);
  browserAt(`${network.origin}/kosik/shrnuti`);
};

const checkout = () =>
  act(async () =>
    render(
      <NextRouter>
        <CartProvider>
          <CheckoutProvider>
            <CartQuoteProvider>
              <CheckoutLayout>
                <ReviewStep />
              </CheckoutLayout>
            </CartQuoteProvider>
          </CheckoutProvider>
        </CartProvider>
      </NextRouter>,
    ),
  );

const Probe = ({
  draftChange,
  lineChange,
}: {
  draftChange?: Partial<CheckoutDraft>;
  lineChange?: Partial<CartLine>;
}) => {
  const {
    acceptTerms,
    accountEmail,
    completeOrder,
    draft,
    methods,
    ready,
    storageError,
    submitted,
    termsChange,
    updateDraft,
  } = useCheckout();
  const { activeCartId, cart, dispatch, selectCart } = useCart();
  return (
    <>
      <data
        data-testid="ready"
        value={String(ready && accountEmail !== null && accountEmail !== "" && methods.length > 0)}
      />
      {termsChange && (
        <button data-testid="accept-terms" onClick={acceptTerms} type="button">
          Accept terms
        </button>
      )}
      <data data-testid="count" value={cart.lines.length} />
      <data data-testid="stock" value={cart.lines[0]?.stockCount} />
      <data data-testid="submitted" value={String(submitted)} />
      <data data-testid="methods" value={methods.length} />
      <button
        data-testid="edit"
        onClick={() => {
          if (lineChange !== undefined) {
            dispatch({
              cart: { ...cart, lines: cart.lines.map((line) => ({ ...line, ...lineChange })) },
              type: "revalidate",
            });
          }
          if (draftChange !== undefined) {
            updateDraft((current) => ({ ...current, ...draftChange }));
          }
        }}
        type="button"
      >
        Edit order
      </button>
      <data data-testid="active" value={activeCartId} />
      <button data-testid="default" onClick={() => selectCart("default")} type="button">
        Default cart
      </button>
      <button data-testid="commission" onClick={() => selectCart("commission")} type="button">
        Commission cart
      </button>
      <data data-testid="failed" value={String(Boolean(storageError))} />
      <data data-testid="delivery" value={draft.deliveryId} />
      <button
        data-testid="submit"
        onClick={() => {
          void completeOrder();
        }}
        type="button"
      >
        Submit
      </button>
    </>
  );
};
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});
beforeEach(() => {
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
        billing: {
          city: "Brno",
          country: "CZ",
          firstName: "Test",
          lastName: "Customer",
          phone: "+420777123456",
          postalCode: "60200",
          street: "Test 1",
        },
        deliveryId: "PPL",
        email: "verified@example.test",
        paymentMethodId: "CASH_ON_DELIVERY",
      },
      version: 1,
    }),
  );
});
describe("OntOS submission recovery", () => {
  it.each([
    { failure: "stock", remount: false },
    { failure: "price", remount: false },
    { failure: "unavailable", remount: false },
    { failure: "stock", remount: true },
    { failure: "price", remount: true },
    { failure: "unavailable", remount: true },
  ])(
    "recovers through the real layout after $failure refresh, remount=$remount",
    async ({ failure, remount }: { failure: string; remount: boolean }) => {
      const user = userEvent.setup();
      const orderId = `persisted-order-${failure}-${remount ? "remount" : "focus"}`;
      const requests: string[] = [];
      let rejectedRefreshes = 0;
      await startNetwork(async (request) => {
        const url = new URL(request.url).pathname;
        if (request.method === "GET" && url === "/cs/potvrzeni-objednavky") {
          return new Response("<!doctype html><title>Objednávka potvrzena</title>", {
            headers: { "content-type": "text/html" },
          });
        }
        if (url.endsWith("/account")) {
          return Response.json({
            account: { email: "verified@example.test", id: "customer" },
            state: "authenticated",
          });
        }
        if (url.endsWith("/checkout")) {
          return Response.json({
            paymentMethods: [
              {
                id: "CASH_ON_DELIVERY",
                priceMinor: 0,
                shippingMethodIds: ["PPL", "DPD"],
                title: "Dobírka (platba při převzetí)",
              },
            ],
            shippingMethods:
              requests.length && remount ? [] : [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
          });
        }
        if (url.endsWith("/cart")) {
          if (requests.length) {
            rejectedRefreshes += 1;
          }
          if (requests.length && failure === "unavailable") {
            return new Response(null, { status: 503 });
          }
          const body = await request.json();
          return Response.json({
            canCheckout: requests.length === 0,
            cart: body.cart,
            issues: requests.length ? ["Stock or price changed after placement"] : [],
            priceChanged: requests.length > 0 && failure === "price",
            totals: requests.length
              ? null
              : {
                  netMinor: 10_761,
                  shippingMinor: 12_900,
                  totalMinor: 13_021,
                  totalVatMinor: 2260,
                },
          });
        }
        if (url !== "/api/ontos/orders") {
          return new Response("Unknown endpoint", { status: 404 });
        }
        requests.push(await request.text());
        if (requests.length === 1) {
          return Response.redirect(disconnectUrl, 307);
        }
        return Response.json({
          orderId,
          orderNumber: "OBJ-1",
          outcome: "REPLAYED",
          totalMinor: 121,
          totalVatMinor: 21,
        });
      });
      let view = await checkout();
      const submit = await waitFor(() => {
        const action = document.querySelector<HTMLButtonElement>(
          'button[type="submit"][data-sf-checkout-action]',
        );
        if (!action) {
          throw new Error("Missing order submit");
        }
        return action;
      });
      await waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
      await user.click(submit);
      await screen.findByRole("alert");
      if (remount) {
        view.unmount();
        view = await checkout();
      } else {
        await act(async () => window.dispatchEvent(new Event("focus")));
      }
      await waitFor(() => expect(rejectedRefreshes).toBeGreaterThan(0));
      const retry = await waitFor(() => {
        const action = document.querySelector<HTMLButtonElement>(
          "section[aria-label]:has(h1) button",
        );
        if (!action) {
          throw new Error("Missing payment recovery action");
        }
        return action;
      });
      expect(retry.hasAttribute("disabled")).toBe(false);
      await user.click(retry);
      await waitFor(() =>
        expect(sessionStorage.getItem("akros-ontos-pending:default")).toBe("null"),
      );
      await settleBrowser();
      expect(requests).toHaveLength(2);
      expect(requests[1]).toBe(requests[0]);
      await waitFor(() =>
        expect(sessionStorage.getItem("akros-ontos-pending:default")).toBe("null"),
      );
      await waitFor(() =>
        expect(window.location.pathname + window.location.search).toBe(
          `/cs/potvrzeni-objednavky?order=${orderId}`,
        ),
      );
      view.unmount();
    },
  );

  it.each([
    { lineChange: { quantity: 2 }, name: "quantity" },
    { lineChange: { priceMinor: 242 }, name: "accepted price" },
    { lineChange: { productId: "other" }, name: "product" },
    { lineChange: { variantId: "other" }, name: "variant" },
    { draftChange: { deliveryId: "DPD" }, name: "shipping" },
    { draftChange: { pickupBranch: "011" as const }, name: "pickup branch" },
    { draftChange: { shipTogether: false }, name: "split shipment permission" },
    { draftChange: { company: "Other company" }, name: "company note" },
    { draftChange: { vatId: "CZ01234567" }, name: "DIČ beyond the note limit" },
    {
      draftChange: {
        delivery: {
          city: "Praha",
          country: "CZ",
          firstName: "Other",
          lastName: "Recipient",
          phone: "+420777123457",
          postalCode: "11000",
          street: "Other 2",
        },
        differentDeliveryAddress: true,
      },
      name: "delivery recipient",
    },
    {
      draftChange: {
        billing: {
          city: "Brno",
          country: "CZ",
          firstName: "Test",
          lastName: "Customer",
          phone: "+420777123456",
          postalCode: "60200",
          street: "Other 2",
        },
      },
      name: "billing address",
    },
  ])(
    "settles the uncertain request by its id after $name edits, never re-sending or replacing it",
    async ({
      draftChange,
      lineChange,
    }: {
      draftChange?: Partial<CheckoutDraft>;
      lineChange?: Partial<CartLine>;
    }) => {
      const user = userEvent.setup();
      const originalDraft = JSON.parse(sessionStorage.getItem("sf-checkout-v2") ?? "null").draft;
      if (draftChange?.vatId !== undefined) {
        originalDraft.company = "Ž".repeat(1000);
        sessionStorage.setItem(
          "sf-checkout-v2",
          JSON.stringify({ draft: originalDraft, version: 1 }),
        );
      }
      const requests: string[] = [];
      const settled: unknown[] = [];
      let quoteChecks = 0;
      await startNetwork(async (request) => {
        const url = new URL(request.url).pathname;
        if (url === "/api/ontos/orders/placement") {
          settled.push(await request.json());
          return Response.json({ orderId: "order-1", orderNumber: "OBJ-1", state: "placed" });
        }
        if (url.endsWith("/checkout")) {
          return Response.json({
            paymentMethods: [
              {
                id: "CASH_ON_DELIVERY",
                priceMinor: 0,
                shippingMethodIds: ["PPL", "DPD"],
                title: "Dobírka (platba při převzetí)",
              },
            ],
            shippingMethods: [
              { id: "PPL", priceMinor: 12_900, title: "PPL" },
              { id: "DPD", priceMinor: 12_900, title: "DPD" },
            ],
          });
        }
        if (url.endsWith("/account")) {
          return Response.json({
            account: { email: "verified@example.test", id: "customer" },
            state: "authenticated",
          });
        }
        if (url.endsWith("/cart")) {
          quoteChecks += 1;
          return Response.json({ canCheckout: true, issues: [], priceChanged: false });
        }
        if (url !== "/api/ontos/orders") {
          return new Response("Unknown endpoint", { status: 404 });
        }
        requests.push(await request.text());
        if (requests.length === 1) {
          return Response.redirect(disconnectUrl, 307);
        }
        return Response.json({
          orderId: "order-1",
          orderNumber: "OBJ-1",
          outcome: "REPLAYED",
          totalMinor: 121,
          totalVatMinor: 21,
        });
      });
      const view = render(
        <CartProvider>
          <CheckoutProvider>
            <Probe draftChange={draftChange} lineChange={lineChange} />
          </CheckoutProvider>
        </CartProvider>,
      );
      await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("ready").value).toBe("true"));
      await user.click(screen.getByTestId("submit"));
      await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("failed").value).toBe("true"));
      const pending = JSON.parse(sessionStorage.getItem("akros-ontos-pending:default") ?? "null");
      await user.click(screen.getByTestId("edit"));
      await user.click(screen.getByTestId("submit"));
      // OntOS settles the earlier submission by its id: it was placed, so that order is confirmed.
      await waitFor(() =>
        expect(screen.getByTestId<HTMLDataElement>("submitted").value).toBe("true"),
      );
      await settleBrowser();
      expect(settled).toEqual([{ clientRequestId: pending.clientRequestId }]);
      expect(requests).toHaveLength(1);
      expect(quoteChecks).toBe(1);
      expect(sessionStorage.getItem("akros-ontos-pending:default")).toBe("null");
      view.unmount();
    },
  );

  it.each([
    { body: "readable", count: "1", lines: [{ productId: "q" }] },
    // An order whose request cannot be read leaves every line, rather than guessing what it held.
    { body: "unreadable", count: "2", lines: [{}, { productId: "q" }] },
  ])(
    "takes only the lines of the settled order out of the cart ($body)",
    async ({ body, count, lines }) => {
      const user = userEvent.setup();
      await startNetwork(async (request) => {
        const url = new URL(request.url).pathname;
        if (url === "/api/ontos/orders/placement") {
          return Response.json({ orderId: "order-1", orderNumber: "OBJ-1", state: "placed" });
        }
        if (url.endsWith("/checkout")) {
          return Response.json({
            paymentMethods: [
              {
                id: "CASH_ON_DELIVERY",
                priceMinor: 0,
                shippingMethodIds: ["PPL"],
                title: "Dobírka",
              },
            ],
            shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
          });
        }
        if (url.endsWith("/account")) {
          return Response.json({ account: { email: "verified@example.test", id: "customer" } });
        }
        if (url.endsWith("/cart")) {
          return Response.json({ canCheckout: true, issues: [], priceChanged: false });
        }
        return Response.redirect(disconnectUrl, 307);
      });
      render(
        <CartProvider>
          <CheckoutProvider>
            <Probe />
          </CheckoutProvider>
        </CartProvider>,
      );
      await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("methods").value).toBe("1"));
      await user.click(screen.getByTestId("submit"));
      await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("failed").value).toBe("true"));
      if (body === "unreadable") {
        const pending = JSON.parse(sessionStorage.getItem("akros-ontos-pending:default") ?? "null");
        sessionStorage.setItem(
          "akros-ontos-pending:default",
          JSON.stringify({ ...pending, body: "not json" }),
        );
      }
      const cart = parseStoredCart(localStorage.getItem("akros-demo-cart-v3"));
      const added = { ...cart.lines[0], name: "Matka", productId: "q", sku: "n", slug: "q" };
      const value = JSON.stringify({ ...cart, lines: [...cart.lines, added] });
      localStorage.setItem("akros-demo-cart-v3", value);
      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "akros-demo-cart-v3",
            newValue: value,
            storageArea: localStorage,
          }),
        );
      });
      await user.click(screen.getByTestId("submit"));
      await waitFor(() =>
        expect(screen.getByTestId<HTMLDataElement>("submitted").value).toBe("true"),
      );
      await settleBrowser();
      expect(screen.getByTestId<HTMLDataElement>("count").value).toBe(count);
      expect(parseStoredCart(localStorage.getItem("akros-demo-cart-v3")).lines).toMatchObject(
        lines,
      );
    },
  );

  it("finds the order of a lost answer when the market closed before the retry", async () => {
    const user = userEvent.setup();
    const requests: string[] = [];
    const settled: unknown[] = [];
    await startNetwork(async (request) => {
      const url = new URL(request.url).pathname;
      if (url === "/api/ontos/orders/placement") {
        settled.push(await request.json());
        return Response.json({ orderId: "order-1", orderNumber: "OBJ-1", state: "placed" });
      }
      if (url.endsWith("/checkout")) {
        return Response.json({
          paymentMethods: [
            {
              id: "CASH_ON_DELIVERY",
              priceMinor: 0,
              shippingMethodIds: ["PPL"],
              title: "Dobírka (platba při převzetí)",
            },
          ],
          shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
        });
      }
      if (url.endsWith("/account")) {
        return Response.json({
          account: { email: "verified@example.test", id: "customer" },
          state: "authenticated",
        });
      }
      if (url.endsWith("/cart")) {
        return Response.json({ canCheckout: true, issues: [], priceChanged: false });
      }
      if (url !== "/api/ontos/orders") {
        return new Response("Unknown endpoint", { status: 404 });
      }
      requests.push(await request.text());
      return requests.length === 1
        ? Response.redirect(disconnectUrl, 307)
        : Response.json({ issues: [{ code: "MARKET_UNAVAILABLE" }] }, { status: 409 });
    });
    render(
      <CartProvider>
        <CheckoutProvider>
          <Probe />
        </CheckoutProvider>
      </CartProvider>,
    );
    await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("ready").value).toBe("true"));
    await user.click(screen.getByTestId("submit"));
    await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("failed").value).toBe("true"));
    const pending = JSON.parse(sessionStorage.getItem("akros-ontos-pending:default") ?? "null");
    await user.click(screen.getByTestId("submit"));
    await waitFor(() =>
      expect(screen.getByTestId<HTMLDataElement>("submitted").value).toBe("true"),
    );
    await settleBrowser();
    expect(requests).toHaveLength(2);
    expect(settled).toEqual([{ clientRequestId: pending.clientRequestId }]);
  });

  it.each([
    "quote",
    "NOT_FOUND",
    "NOT_AVAILABLE",
    "VARIANT_REQUIRED",
    "OUT_OF_STOCK",
    "INSUFFICIENT_STOCK",
    "AVAILABILITY_UNKNOWN",
    "MINIMUM_QUANTITY",
    "PACKAGE_QUANTITY",
    "PRICE_CHANGED",
    "PRICE_UNAVAILABLE",
    "SHIPPING_PRICE_CHANGED",
    "MARKET_UNAVAILABLE",
  ])("allows semantic edits after a confirmed %s rejection", async (rejection: string) => {
    const user = userEvent.setup();
    const requests: string[] = [];
    let quoteChecks = 0;
    await startNetwork(async (request) => {
      const url = new URL(request.url).pathname;
      if (url.endsWith("/checkout")) {
        return Response.json({
          paymentMethods: [
            {
              id: "CASH_ON_DELIVERY",
              priceMinor: 0,
              shippingMethodIds: ["PPL", "DPD"],
              title: "Dobírka (platba při převzetí)",
            },
          ],
          shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
        });
      }
      if (url.endsWith("/account")) {
        return Response.json({
          account: { email: "verified@example.test", id: "customer" },
          state: "authenticated",
        });
      }
      if (url.endsWith("/cart")) {
        quoteChecks += 1;
        const blocked = rejection === "quote" && quoteChecks === 1;
        return Response.json({
          canCheckout: !blocked,
          issues: blocked ? ["Unavailable"] : [],
          priceChanged: false,
        });
      }
      if (url !== "/api/ontos/orders") {
        return new Response("Unknown endpoint", { status: 404 });
      }
      requests.push(await request.text());
      if (rejection !== "quote" && requests.length === 1) {
        return Response.json(
          {
            issues: [
              {
                code: rejection,
                message: "Rejected",
              },
            ],
          },
          { status: 409 },
        );
      }
      return Response.json({
        orderId: "order-2",
        orderNumber: "OBJ-2",
        outcome: "PLACED",
        totalMinor: 242,
        totalVatMinor: 42,
      });
    });
    render(
      <CartProvider>
        <CheckoutProvider>
          <Probe lineChange={{ quantity: 2 }} />
        </CheckoutProvider>
      </CartProvider>,
    );
    await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("ready").value).toBe("true"));
    await user.click(screen.getByTestId("submit"));
    await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("failed").value).toBe("true"));
    const pending = JSON.parse(sessionStorage.getItem("akros-ontos-pending:default") ?? "null");
    expect(pending.sent).toBe(false);
    await user.click(screen.getByTestId("edit"));
    await user.click(screen.getByTestId("submit"));
    await waitFor(() =>
      expect(screen.getByTestId<HTMLDataElement>("submitted").value).toBe("true"),
    );
    const placed = JSON.parse(requests.at(-1) ?? "null");
    expect(placed.clientRequestId).not.toBe(pending.clientRequestId);
    expect(placed.cart.lines[0].quantity).toBe(2);
    await settleBrowser();
    // A refused shipping or goods price also reads the cart again, so the page offers the current prices to accept.
    expect(quoteChecks).toBe(
      ["PRICE_CHANGED", "SHIPPING_PRICE_CHANGED"].includes(rejection) ? 3 : 2,
    );
    expect(requests).toHaveLength(rejection === "quote" ? 1 : 2);
  });

  it.each([false, true])(
    "submits selected DPD and COD only at accepted rates, changed before submit: %s",
    async (changed) => {
      const user = userEvent.setup();
      const cart = parseStoredCart(localStorage.getItem("akros-demo-cart-v3"));
      localStorage.setItem(
        "akros-demo-cart-v3",
        JSON.stringify({ ...cart, lines: cart.lines.map((line) => ({ ...line, vatRate: 21 })) }),
      );
      let dpdFee = 5000;
      const orders: unknown[] = [];
      await startNetwork(async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/api/ontos/checkout") {
          return Response.json({
            parcelTariffs: {
              DPD: {
                codMinor: dpdFee,
                freeFromMinor: 300_000,
                grossPriceMinor: 15_000,
                maxLengthCm: 170,
              },
              PPL: {
                codMinor: 4000,
                freeFromMinor: 300_000,
                grossPriceMinor: 13_000,
                maxLengthCm: 120,
              },
            },
            paymentMethods: [
              {
                id: "CASH_ON_DELIVERY",
                priceMinor: 0,
                shippingMethodIds: ["PPL", "DPD"],
                title: "Dobírka",
              },
            ],
            shippingMethods: [
              { id: "PPL", priceMinor: 12_900, title: "PPL" },
              { id: "DPD", priceMinor: 12_900, title: "DPD" },
            ],
          });
        }
        if (path.endsWith("/account")) {
          return Response.json({ account: null });
        }
        if (path.endsWith("/cart")) {
          return Response.json({ canCheckout: true, issues: [], priceChanged: false });
        }
        if (path !== "/api/ontos/orders") {
          return new Response(null, { status: 404 });
        }
        orders.push(await request.json());
        return Response.json({
          orderId: "parcel-order",
          orderNumber: "OBJ-1",
          outcome: "PLACED",
          totalMinor: 15_121 + dpdFee,
          totalVatMinor: 3492,
        });
      });
      render(
        <NextRouter>
          <CartProvider>
            <CheckoutProvider>
              <DeliveryPaymentStep />
              <Probe />
            </CheckoutProvider>
          </CartProvider>
        </NextRouter>,
      );
      expect(await screen.findByText("130 Kč")).toBeDefined();
      expect(screen.getByText("40 Kč")).toBeDefined();
      expect(screen.getByText("150 Kč")).toBeDefined();
      const together = screen.getByRole<HTMLInputElement>("checkbox", {
        name: "Odeslat objednávku najednou",
      });
      expect(together.checked).toBe(true);
      await user.click(together);
      expect(together.checked).toBe(false);
      await user.click(screen.getByText(/DPD/u));
      expect(together.checked).toBe(false);
      expect(await screen.findByText("50 Kč")).toBeDefined();
      expect(screen.queryByText("40 Kč")).toBeNull();
      if (changed) {
        dpdFee = 5500;
        await user.click(screen.getByTestId("submit"));
        expect(await screen.findByText("55 Kč")).toBeDefined();
        const accept = await screen.findByTestId("accept-terms");
        await waitFor(() =>
          expect(screen.getByTestId<HTMLDataElement>("failed").value).toBe("true"),
        );
        expect(orders).toHaveLength(0);
        await user.click(accept);
      }
      await user.click(screen.getByTestId("submit"));
      await waitFor(() =>
        expect(screen.getByTestId<HTMLDataElement>("submitted").value).toBe("true"),
      );
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({
        draft: { deliveryId: "DPD", paymentMethodId: "CASH_ON_DELIVERY", shipTogether: false },
        terms: { paymentMinor: dpdFee, shippingMinor: 15_000 },
      });
    },
  );

  it("checks the shipping offer and the cart side by side before sending the order", async () => {
    const user = userEvent.setup();
    const quoteArrived = Promise.withResolvers<null>();
    const sent: string[] = [];
    let submitting = false;
    await startNetwork(async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/checkout")) {
        if (submitting) {
          sent.push("checkout");
          // Answered only once the cart check is on its way too: checks in a row would never finish.
          await quoteArrived.promise;
        }
        return Response.json({
          paymentMethods: [
            {
              id: "CASH_ON_DELIVERY",
              priceMinor: 0,
              shippingMethodIds: ["PPL"],
              title: "Dobírka",
            },
          ],
          shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
        });
      }
      if (pathname.endsWith("/account")) {
        return Response.json({
          account: { email: "verified@example.test", id: "customer" },
          state: "authenticated",
        });
      }
      if (pathname.endsWith("/cart")) {
        sent.push("cart");
        quoteArrived.resolve(null);
        return Response.json({ canCheckout: true, issues: [], priceChanged: false });
      }
      sent.push("order");
      return Response.json({
        orderId: "order-1",
        orderNumber: "OBJ-1",
        outcome: "PLACED",
        totalMinor: 121,
        totalVatMinor: 21,
      });
    });
    render(
      <CartProvider>
        <CheckoutProvider>
          <Probe />
        </CheckoutProvider>
      </CartProvider>,
    );
    await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("ready").value).toBe("true"));
    submitting = true;
    await user.click(screen.getByTestId("submit"));
    await waitFor(() =>
      expect(screen.getByTestId<HTMLDataElement>("submitted").value).toBe("true"),
    );
    expect(sent.toSorted()).toEqual(["cart", "checkout", "order"]);
    expect(sent.at(-1)).toBe("order");
  });

  it("places a guest order without an account and keeps the receipt for the guest confirmation", async () => {
    const user = userEvent.setup();
    await startNetwork(async (request) => {
      const url = new URL(request.url).pathname;
      if (url.endsWith("/checkout")) {
        return Response.json({
          paymentMethods: [
            {
              id: "CASH_ON_DELIVERY",
              priceMinor: 0,
              shippingMethodIds: ["PPL", "DPD"],
              title: "Dobírka (platba při převzetí)",
            },
          ],
          shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
        });
      }
      if (url.endsWith("/account")) {
        return Response.json({ account: null });
      }
      if (url.endsWith("/cart")) {
        return Response.json({ canCheckout: true, issues: [], priceChanged: false });
      }
      if (url !== "/api/ontos/orders") {
        return new Response("Unknown endpoint", { status: 404 });
      }
      return Response.json({
        orderId: "guest-order-1",
        orderNumber: "OBJ-2026-0100",
        outcome: "PLACED",
        totalMinor: 121,
        totalVatMinor: 21,
      });
    });
    const cart = JSON.parse(localStorage.getItem("akros-demo-cart-v3") ?? "null");
    const material = { ...cart.lines[0], name: "Tyč", sku: "BAR", unit: "m", variantId: "v1" };
    localStorage.setItem("akros-demo-cart-v3", JSON.stringify({ ...cart, lines: [material] }));
    const stored = JSON.parse(sessionStorage.getItem("sf-checkout-v2") ?? "null");
    stored.draft.cuttingNotes = { [cartLineKey({ ...material, variantId: "v2" })]: "Other item" };
    sessionStorage.setItem("sf-checkout-v2", JSON.stringify(stored));
    render(
      <NextRouter>
        <CartProvider>
          <CheckoutProvider>
            <AddressStep />
            <Probe />
          </CheckoutProvider>
        </CartProvider>
      </NextRouter>,
    );
    await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("methods").value).toBe("1"));
    const cutting = screen.getByRole("textbox", { name: /Tyč.*BAR/u });
    await user.type(cutting, "2 × 500 mm");
    const note = screen.getByRole("textbox", { name: /Poznámka k objednávce/u });
    fireEvent.change(note, { target: { value: "x".repeat(990) } });
    const form = note.closest("form");
    if (!form) {
      throw new Error("Missing checkout form");
    }
    fireEvent.submit(form);
    expect(await screen.findByText(/nejvýše 1000 znaků/u)).toBeDefined();
    fireEvent.change(note, { target: { value: "Balit zvlášť" } });
    await user.click(screen.getByTestId("submit"));
    await waitFor(() =>
      expect(screen.getByTestId<HTMLDataElement>("submitted").value).toBe("true"),
    );
    expect(screen.getByTestId<HTMLDataElement>("failed").value).toBe("false");
    await settleBrowser();
    const orderRequests = network.requests.filter(
      (request) => new URL(request.url).pathname === "/api/ontos/orders",
    );
    expect(orderRequests).toHaveLength(1);
    const [request] = orderRequests;
    if (request === undefined) {
      throw new Error("Missing order request");
    }
    expect(new URL(request.url).pathname).toBe("/api/ontos/orders");
    const body = await request.json();
    expect(body.draft.note).toBe("Balit zvlášť\nŘezání [BAR, 1 m]: 2 × 500 mm");
    expect(body.draft.cuttingNotes).toBeUndefined();
    expect(body.cart.lines).toEqual([material]);
    expect(body.draft.email).toBe("verified@example.test");
    expect(JSON.parse(sessionStorage.getItem("sf-guest-order") ?? "null")).toEqual({
      clientRequestId: body.clientRequestId,
      email: "verified@example.test",
      note: body.draft.note.trim(),
      orderId: "guest-order-1",
      orderNumber: "OBJ-2026-0100",
    });
  });

  it.each([
    { delivered: true, name: "" },
    { delivered: false, name: ", even before its event arrives" },
  ])("keeps what another tab added while the order was on its way$name", async ({ delivered }) => {
    const user = userEvent.setup();
    const pendingOrder = Promise.withResolvers<Response>();
    const orderArrived = Promise.withResolvers<null>();
    await startNetwork(async (request) => {
      const url = new URL(request.url).pathname;
      if (url.endsWith("/checkout")) {
        return Response.json({
          paymentMethods: [
            {
              id: "CASH_ON_DELIVERY",
              priceMinor: 0,
              shippingMethodIds: ["PPL"],
              title: "Dobírka",
            },
          ],
          shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
        });
      }
      if (url.endsWith("/account")) {
        return Response.json({ account: { email: "verified@example.test", id: "customer" } });
      }
      if (url.endsWith("/cart")) {
        return Response.json({ canCheckout: true, issues: [], priceChanged: false });
      }
      orderArrived.resolve(null);
      return await pendingOrder.promise;
    });
    render(
      <CartProvider>
        <CheckoutProvider>
          <Probe />
        </CheckoutProvider>
      </CartProvider>,
    );
    await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("methods").value).toBe("1"));
    await user.click(screen.getByTestId("submit"));
    await orderArrived.promise;
    const cart = parseStoredCart(localStorage.getItem("akros-demo-cart-v3"));
    const [ordered] = cart.lines;
    const added = { ...ordered, name: "Matka", productId: "q", sku: "n", slug: "q" };
    const value = JSON.stringify({ ...cart, lines: [{ ...ordered, quantity: 3 }, added] });
    localStorage.setItem("akros-demo-cart-v3", value);
    if (delivered) {
      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "akros-demo-cart-v3",
            newValue: value,
            storageArea: localStorage,
          }),
        );
      });
    }
    await act(async () => {
      pendingOrder.resolve(
        Response.json({
          orderId: "order-1",
          orderNumber: "OBJ-1",
          outcome: "PLACED",
          totalMinor: 121,
          totalVatMinor: 21,
        }),
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId<HTMLDataElement>("submitted").value).toBe("true"),
    );
    expect(screen.getByTestId<HTMLDataElement>("count").value).toBe("2");
    expect(parseStoredCart(localStorage.getItem("akros-demo-cart-v3")).lines).toMatchObject([
      { productId: "p", quantity: 2 },
      { productId: "q", quantity: 1 },
    ]);
  });

  it("submits once and clears only the submitted cart after switching carts during an order request", async () => {
    const user = userEvent.setup();
    const cart = JSON.parse(localStorage.getItem("akros-demo-cart-v3") ?? "null");
    let collection = createCartCollection(cart, {
      commission: "Komisní košík",
      default: "Výchozí košík",
    });
    collection.carts[1].cart = { ...cart, lines: [{ ...cart.lines[0], quantity: 3 }] };
    localStorage.clear();
    const pendingOrder = Promise.withResolvers<Response>();
    const orderArrived = Promise.withResolvers<null>();
    await startNetwork(async (request) => {
      const url = new URL(request.url).pathname;
      if (url.endsWith("/carts")) {
        if (request.method === "POST") {
          const body = await request.json();
          ({ collection } = body.command);
          return Response.json({ revision: body.expectedRevision + 1 });
        }
        return Response.json({
          collection,
          customerAccountId: "customer",
          marketId: "50000000-0000-4000-8000-000000000001",
          revision: 1,
        });
      }
      if (url.endsWith("/checkout")) {
        return Response.json({
          paymentMethods: [
            {
              id: "CASH_ON_DELIVERY",
              priceMinor: 0,
              shippingMethodIds: ["PPL", "DPD"],
              title: "Dobírka (platba při převzetí)",
            },
          ],
          shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
        });
      }
      if (url.endsWith("/account")) {
        return Response.json({
          account: { email: "verified@example.test", id: "customer", name: "Customer" },
          state: "authenticated",
        });
      }
      if (url.endsWith("/cart")) {
        return Response.json({ canCheckout: true, issues: [], priceChanged: false });
      }
      if (url !== "/api/ontos/orders") {
        return new Response("Unknown endpoint", { status: 404 });
      }
      orderArrived.resolve(null);
      return await pendingOrder.promise;
    });
    render(
      <CartProvider accountBacked>
        <CheckoutProvider>
          <Probe />
        </CheckoutProvider>
      </CartProvider>,
    );
    await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("ready").value).toBe("true"));
    await user.click(screen.getByTestId("submit"));
    await orderArrived.promise;
    await user.click(screen.getByTestId("submit"));
    expect(
      network.requests.filter((request) => new URL(request.url).pathname === "/api/ontos/orders"),
    ).toHaveLength(1);
    await user.click(screen.getByTestId("commission"));
    expect(screen.getByTestId<HTMLDataElement>("active").value).toBe("commission");
    await act(async () => {
      pendingOrder.resolve(
        Response.json({
          orderId: "order-persisted-1",
          orderNumber: "OBJ-2026-0099",
          outcome: "PLACED",
          totalMinor: 121,
          totalVatMinor: 21,
        }),
      );
    });
    expect(screen.getByTestId<HTMLDataElement>("count").value).toBe("1");
    await waitFor(() => {
      const stored = collection;
      expect(stored.activeCartId).toBe("commission");
      expect(stored.carts[0].cart.lines).toEqual([]);
      expect(stored.carts[1].cart.lines[0].quantity).toBe(3);
    });
    await settleBrowser();
    expect(
      network.requests.filter((request) => new URL(request.url).pathname === "/api/ontos/orders"),
    ).toHaveLength(1);
    await user.click(screen.getByTestId("default"));
    expect(screen.getByTestId<HTMLDataElement>("count").value).toBe("0");
    await user.click(screen.getByTestId("commission"));
    expect(screen.getByTestId<HTMLDataElement>("count").value).toBe("1");
  });

  it.each([
    "http",
    "json-shape",
    "invalid-json",
    "network",
    "network-remount",
    "unknown-rejection",
  ])(
    "replays the exact pending request after %s failure and a stock-only refresh",
    async (failure: string) => {
      const user = userEvent.setup();
      const requests: string[] = [];
      let quoteChecks = 0;
      let attempted = false;
      await startNetwork(async (request) => {
        const url = new URL(request.url).pathname;
        if (url.endsWith("/checkout")) {
          return Response.json({
            paymentMethods: [
              {
                id: "CASH_ON_DELIVERY",
                priceMinor: 0,
                shippingMethodIds: ["PPL", "DPD"],
                title: "Dobírka (platba při převzetí)",
              },
            ],
            shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
          });
        }
        if (url.endsWith("/account")) {
          return Response.json({
            account: { email: "verified@example.test", id: "customer", name: "Customer" },
            state: "authenticated",
          });
        }
        if (url.endsWith("/cart")) {
          quoteChecks += 1;
          return Response.json({
            canCheckout: !attempted,
            issues: attempted ? ["Stock already debited"] : [],
            priceChanged: false,
          });
        }
        if (url !== "/api/ontos/orders") {
          return new Response("Unknown endpoint", { status: 404 });
        }
        requests.push(await request.text());
        if (!attempted) {
          attempted = true;
          if (failure === "unknown-rejection") {
            return Response.json(
              { issues: [{ code: "OUT_OF_STOCK" }, { code: "UNKNOWN_REJECTION" }] },
              { status: 409 },
            );
          }
          if (failure.startsWith("network")) {
            return Response.redirect(disconnectUrl, 307);
          }
          if (failure === "http") {
            return Response.json({ error: "unavailable" }, { status: 503 });
          }
          if (failure === "json-shape") {
            return Response.json({});
          }
          return new Response("broken JSON");
        }
        return Response.json({
          orderId: "order-persisted-1",
          orderNumber: "OBJ-2026-0099",
          outcome: "REPLAYED",
          totalMinor: 121,
          totalVatMinor: 21,
        });
      });
      const view = render(
        <CartProvider>
          <CheckoutProvider>
            <Probe lineChange={{ stockCount: 99 }} />
          </CheckoutProvider>
        </CartProvider>,
      );
      await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("ready").value).toBe("true"));
      expect(screen.getByTestId<HTMLDataElement>("delivery").value).toBe("PPL");
      await user.click(screen.getByTestId("submit"));
      await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("failed").value).toBe("true"));
      expect(screen.getByTestId<HTMLDataElement>("count").value).toBe("1");
      expect(sessionStorage.getItem("akros-demo-order-v1")).toBeNull();
      const pending = sessionStorage.getItem("akros-ontos-pending:default");
      expect(JSON.parse(pending ?? "null").body).toBe(requests[0]);
      await user.click(screen.getByTestId("edit"));
      expect(screen.getByTestId<HTMLDataElement>("stock").value).toBe("99");
      expect(sessionStorage.getItem("akros-ontos-pending:default")).toBe(pending);
      if (failure === "network-remount") {
        view.unmount();
        render(
          <CartProvider>
            <CheckoutProvider>
              <Probe />
            </CheckoutProvider>
          </CartProvider>,
        );
      }
      await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("ready").value).toBe("true"));
      expect(screen.getByTestId<HTMLDataElement>("stock").value).toBe("99");
      await user.click(screen.getByTestId("submit"));
      await waitFor(() => expect(screen.getByTestId<HTMLDataElement>("count").value).toBe("0"));
      expect(screen.getByTestId<HTMLDataElement>("submitted").value).toBe("true");
      await settleBrowser();
      expect(quoteChecks).toBe(1);
      expect(requests).toHaveLength(2);
      expect(JSON.parse(requests[1]).clientRequestId).toBe(JSON.parse(requests[0]).clientRequestId);
      expect(requests[0]).toBe(requests[1]);
      expect(sessionStorage.getItem("akros-demo-order-v1")).toBeNull();
    },
  );
});
