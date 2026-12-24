import { Schema } from "effect";
import { useLayoutEffect } from "react";
import { settleBrowser } from "../support/browser";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";
import { CheckoutProvider, useCheckout } from "@/features/checkout/checkout-provider";
import { CartProvider } from "@/features/cart/cart-provider";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";

const Probe = ({ onAccountReady }: { onAccountReady?: (email: string) => void }) => {
  const {
    accountEmail,
    accountReady,
    completeOrder,
    draft,
    methods,
    ready,

    updateDraft,
  } = useCheckout();
  // Record every committed ready email before DOM-based waits can resolve.
  useLayoutEffect(() => {
    if (accountReady) {
      onAccountReady?.(draft.email);
    }
  }, [accountReady, draft.email, onAccountReady]);

  return (
    <>
      <input
        data-testid="Ready"
        readOnly
        type="hidden"
        value={String(ready && accountEmail !== null && methods.length > 0)}
      />
      <input data-testid="Contact" readOnly type="hidden" value={draft.email} />
      <input data-testid="Company" readOnly type="hidden" value={draft.company} />

      <button
        data-testid="edit"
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
      return Response.json({
        account: { email: "verified@example.test", id: "customer", name: "Customer" },
        state: "authenticated",
      });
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
  await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Ready").value).toBe("true"));
  expect(screen.getByTestId<HTMLInputElement>("Contact").value).toBe("verified@example.test");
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
  await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("Ready").value).toBe("true"));
  expect(screen.getByTestId<HTMLInputElement>("Company").value).toBe("Entered");
  await user.click(screen.getByTestId("edit"));
  expect(savedDraft().company).toBe("Edited");
  await settleBrowser();
  expect(sessionStorage.getItem("akros-demo-order-v1")).toBeNull();
});
