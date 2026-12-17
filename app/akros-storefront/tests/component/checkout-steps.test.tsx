import { renderStorefront } from "../support/storefront";
import { settleBrowser } from "../support/browser";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "next/dist/client/app-bootstrap";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { publicAppRouterInstance } from "next/dist/client/components/app-router-instance";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CartProvider } from "@/features/cart/cart-provider";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";
import { CartQuoteProvider } from "@/ontos/cart-revalidation";
import { DeliveryPaymentStep } from "@/features/checkout/delivery-payment-step";
import { AddressStep } from "@/features/checkout/address-step";
import type { ReactNode } from "react";
import { browserAt, serveHttp } from "../support/http";
import { NextRouter } from "../support/router";

let network: Awaited<ReturnType<typeof serveHttp>>;
let signedIn = false;
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});
beforeEach(async () => {
  signedIn = false;
  localStorage.clear();
  sessionStorage.clear();
  network = await serveHttp((request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/api/ontos/checkout") {
      return Response.json({
        paymentMethods: [
          { id: "BANK_TRANSFER_ADVANCE", priceMinor: 0, title: "Bankovní převod" },
          { id: "CASH_ON_DELIVERY", priceMinor: 0, title: "Platba v hotovosti" },
        ],
        shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "Owner shipping" }],
      });
    }
    if (request.method === "GET" && pathname === "/api/ontos/account") {
      return Response.json({ account: signedIn ? { email: "customer@example.test" } : null });
    }
    if (request.method === "GET" && pathname === "/cs/kosik/dodaci-udaje") {
      return new Response("<!doctype html><title>Dodací údaje</title>", {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("Unknown endpoint", { status: 404 });
  });
  browserAt(`${network.origin}/cs/kosik/doprava-platba`);
});
const renderStep = async (child: ReactNode) => {
  await act(async () => {
    renderStorefront(
      <CartProvider storage={null}>
        <CheckoutProvider>
          <CartQuoteProvider>{child}</CartQuoteProvider>
        </CheckoutProvider>
      </CartProvider>,
    );
  });
};
it("offers owner shipping and payment methods without fictitious pickup locations", async () => {
  const user = userEvent.setup();
  await renderStep(
    <NextRouter>
      <DeliveryPaymentStep />
    </NextRouter>,
  );
  const radio = await screen.findByRole("radio", { name: /Owner shipping/u });
  expect(screen.getAllByRole("radio")).toHaveLength(3);
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /Platba v hotovosti/u }).checked).toBe(
    true,
  );
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /Bankovní převod/u }).checked).toBe(
    false,
  );
  expect(screen.queryByRole("combobox")).toBeNull();
  await user.click(screen.getByRole("radio", { name: /Bankovní převod/u }));
  expect(JSON.parse(sessionStorage.getItem("sf-checkout-v2") ?? "null").draft.paymentMethodId).toBe(
    "BANK_TRANSFER_ADVANCE",
  );
  await user.click(radio);
  await act(async () => {
    await user.click(screen.getByRole("button", { name: "Dodací údaje" }));
  });
  await waitFor(() => expect(window.location.pathname).toBe("/cs/kosik/dodaci-udaje"));
  await settleBrowser();
  expect(
    network.requests.some((request) => new URL(request.url).pathname === "/cs/kosik/dodaci-udaje"),
  ).toBe(true);
});
it("shows initially empty editable addresses and blocks incomplete delivery data", async () => {
  const user = userEvent.setup();
  await renderStep(
    <AppRouterContext.Provider value={publicAppRouterInstance}>
      <AddressStep />
    </AppRouterContext.Provider>,
  );
  const email = screen.getByLabelText(/E-mail/u);
  expect(email).toHaveProperty("value", "");
  const initialPath = window.location.pathname;
  await user.click(screen.getByRole("button", { name: "Souhrn objednávky" }));
  expect(screen.getByText("Zadejte platný e-mail.")).toBeTruthy();
  await settleBrowser();
  expect(window.location.pathname).toBe(initialPath);
  expect(
    network.requests.some((request) => new URL(request.url).pathname === "/cs/kosik/shrnuti"),
  ).toBe(false);
  await user.type(email, "entered@example.test");
  expect(JSON.parse(sessionStorage.getItem("sf-checkout-v2") ?? "null").draft.email).toBe(
    "entered@example.test",
  );
});

it("applies the selected saved billing address to the checkout form", async () => {
  signedIn = true;
  const user = userEvent.setup();
  await renderStep(
    <AppRouterContext.Provider value={publicAppRouterInstance}>
      <AddressStep
        addresses={[
          {
            city: "Praha",
            country: "CZ",
            id: "billing-prague",
            postalCode: "102 00",
            purposes: ["BILLING"],
            street: "Javorová 18",
          },
          {
            city: "Brno",
            country: "CZ",
            id: "billing-brno",
            postalCode: "602 00",
            purposes: ["BILLING"],
            street: "Smetanova 22",
          },
          {
            city: "Most",
            country: "CZ",
            id: "delivery-only",
            postalCode: "434 01",
            purposes: ["DELIVERY"],
            street: "Dlouhá 7",
          },
        ]}
      />
    </AppRouterContext.Provider>,
  );
  const select = await screen.findByRole("combobox", { name: /Uložená fakturační adresa/u });
  await user.click(select);
  expect(screen.queryByRole("option", { name: /Dlouhá 7/u })).toBeNull();
  await user.click(await screen.findByRole("option", { name: "Smetanova 22, 602 00 Brno" }));
  expect(screen.getByRole("combobox", { name: /^Ulice, č.p./u })).toHaveProperty(
    "value",
    "Smetanova 22",
  );
  expect(screen.getByLabelText(/^Město/u)).toHaveProperty("value", "Brno");
  expect(screen.getByLabelText(/^PSČ/u)).toHaveProperty("value", "602 00");
});
