import { Schema } from "effect";
import { useLayoutEffect } from "react";
import { settleBrowser } from "../support/browser";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";
import { CheckoutProvider, useCheckout } from "@/features/checkout/checkout-provider";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";

const Probe = ({ onAccountReady }: { onAccountReady?: (email: string) => void }) => {
  const {
    accountEmail,
    accountReady,
    completeOrder,
    draft,
    methods,
    ready,
    storageError,
    updateDraft,
  } = useCheckout();
  // Record every committed ready email before DOM-based waits can resolve.
  useLayoutEffect(() => {
    if (accountReady) {
      onAccountReady?.(draft.email);
    }
  }, [accountReady, draft.email, onAccountReady]);
  const { cart } = useCart();
  return (
    <>
      <output aria-label="Ready">
        {String(ready && accountEmail !== null && methods.length > 0)}
      </output>
      <output aria-label="Contact">{draft.email}</output>
      <output aria-label="Company">{draft.company}</output>
      <output aria-label="Cart">{cart.lines.length}</output>
      <output aria-label="Error">{storageError}</output>
      <button
        onClick={() => updateDraft((value) => ({ ...value, company: "Edited" }))}
        type="button"
      >
        Edit
      </button>
      <button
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

const readSavedDraft = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      draft: Schema.Struct({
        billing: Schema.Struct({ firstName: Schema.String, street: Schema.String }),
        company: Schema.String,
      }),
    }),
  ),
);
const savedDraft = () => readSavedDraft(sessionStorage.getItem("sf-checkout-v2")).draft;

let network: Awaited<ReturnType<typeof serveHttp>>;

afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});
beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  network = await serveHttp((request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/api/ontos/checkout") {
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
    if (request.method === "GET" && pathname === "/api/ontos/account") {
      return Response.json({ account: { email: "verified@example.test", name: "Customer" } });
    }
    return Response.json({}, { status: 503 });
  });
  browserAt(network.origin);
});
it("starts with empty address fields and prefills the admitted email before publishing account readiness", async () => {
  const readyContacts = new Set<string>();
  const rememberContact = (email: string) => {
    readyContacts.add(email);
  };
  render(
    <CartProvider storage={null}>
      <CheckoutProvider>
        <Probe onAccountReady={rememberContact} />
      </CheckoutProvider>
    </CartProvider>,
  );
  await waitFor(() => expect(screen.getByLabelText("Ready").textContent).toBe("true"));
  expect(screen.getByLabelText("Contact").textContent).toBe("verified@example.test");
  expect(readyContacts).toEqual(new Set(["verified@example.test"]));
  const saved = savedDraft();
  expect(saved.billing.street).toBe("");
  expect(saved.billing.firstName).toBe("");
});
it("restores unfinished customer-entered drafts without inventing a saved order", async () => {
  const user = userEvent.setup();
  sessionStorage.setItem(
    "sf-checkout-v2",
    JSON.stringify({ draft: { ...createCheckoutDraft(), company: "Entered" }, version: 1 }),
  );
  render(
    <CartProvider storage={null}>
      <CheckoutProvider>
        <Probe />
      </CheckoutProvider>
    </CartProvider>,
  );
  await waitFor(() => expect(screen.getByLabelText("Ready").textContent).toBe("true"));
  expect(screen.getByLabelText("Company").textContent).toBe("Entered");
  await user.click(screen.getByText("Edit"));
  expect(savedDraft().company).toBe("Edited");
  await settleBrowser();
  expect(sessionStorage.getItem("akros-demo-order-v1")).toBeNull();
});
