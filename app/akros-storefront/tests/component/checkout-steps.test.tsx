import { renderStorefront, StorefrontProviders } from "../support/storefront";
import { testMarket } from "../support/market-fixture";
import type { ClientMarket } from "@/ontos/market-context";
import { settleBrowser } from "../support/browser";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "next/dist/client/app-bootstrap";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { publicAppRouterInstance } from "next/dist/client/components/app-router-instance";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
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
/** The pickup checkout: carriers and personal pickup, each payment naming the shipping it goes with. */
let pickupCheckout = false;
const pickupOptions = {
  paymentMethods: [
    {
      id: "BANK_TRANSFER_ADVANCE",
      priceMinor: 0,
      shippingMethodIds: ["PPL", "OSOBNI_ODBER"],
      title: "Bankovní převod",
    },
    {
      id: "CASH_ON_DELIVERY",
      priceMinor: 0,
      shippingMethodIds: ["PPL"],
      title: "Dobírka (platba při převzetí)",
    },
    {
      id: "CASH_AT_STORE",
      priceMinor: 0,
      shippingMethodIds: ["OSOBNI_ODBER"],
      title: "Platba v prodejně při převzetí",
    },
  ],
  shippingMethods: [
    { id: "PPL", priceMinor: 12_900, title: "PPL – doručení na adresu" },
    { id: "OSOBNI_ODBER", priceMinor: 0, title: "Osobní odběr" },
  ],
};
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});
beforeEach(async () => {
  signedIn = false;
  pickupCheckout = false;
  localStorage.clear();
  sessionStorage.clear();
  network = await serveHttp((request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/api/ontos/checkout" && pickupCheckout) {
      return Response.json(pickupOptions);
    }
    if (request.method === "GET" && pathname === "/api/ontos/checkout") {
      return Response.json({
        paymentMethods: [
          {
            id: "BANK_TRANSFER_ADVANCE",
            priceMinor: 0,
            shippingMethodIds: ["PPL", "OWNER_ONLY"],
            title: "Bankovní převod",
          },
          {
            id: "CASH_ON_DELIVERY",
            priceMinor: 0,
            shippingMethodIds: ["PPL", "OWNER_ONLY"],
            title: "Dobírka (platba při převzetí)",
          },
          {
            id: "OWNER_ONLY",
            priceMinor: 0,
            shippingMethodIds: ["PPL", "OWNER_ONLY"],
            title: "Owner payment",
          },
        ],
        shippingMethods: [
          { id: "PPL", priceMinor: 12_900, title: "PPL – doručení na adresu" },
          { id: "OWNER_ONLY", priceMinor: 0, title: "Owner shipping" },
        ],
      });
    }
    if (request.method === "GET" && pathname === "/api/ontos/account") {
      return Response.json({ account: signedIn ? { email: "customer@example.test" } : null });
    }
    if (
      request.method === "GET" &&
      ["/cs/kosik/dodaci-udaje", "/sk/kosik/zhrnutie"].includes(pathname)
    ) {
      return new Response("<!doctype html><title>Dodací údaje</title>", {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("Unknown endpoint", { status: 404 });
  });
  browserAt(`${network.origin}/cs/kosik/doprava-platba`);
});
const renderStep = async (child: ReactNode, market?: ClientMarket) => {
  await act(async () => {
    renderStorefront(
      <CartProvider storage={null}>
        <CheckoutProvider>
          <CartQuoteProvider>{child}</CartQuoteProvider>
        </CheckoutProvider>
      </CartProvider>,
      market && {
        wrapper: ({ children }) => (
          <StorefrontProviders market={market}>{children}</StorefrontProviders>
        ),
      },
    );
  });
};
const storedDraft = () => {
  const key = Object.keys(sessionStorage).find((name) => name.startsWith("sf-checkout-v2"));
  return JSON.parse(sessionStorage.getItem(key ?? "") ?? "null").draft;
};
it("offers owner shipping and payment methods without fictitious pickup locations", async () => {
  const user = userEvent.setup();
  await renderStep(
    <NextRouter>
      <DeliveryPaymentStep />
    </NextRouter>,
  );
  const radio = await screen.findByRole("radio", { name: /PPL – doručení na adresu/u });
  expect(screen.getAllByRole("radio")).toHaveLength(5);
  // Payment is an explicit choice, like shipping: nothing is pre-selected.
  expect(
    screen.getAllByRole<HTMLInputElement>("radio").filter((input) => input.checked),
  ).toHaveLength(0);
  expect(screen.queryByRole("combobox")).toBeNull();
  await user.click(radio);
  const next = screen.getByRole("button", { name: "Dodací údaje" });
  expect(next).toHaveProperty("disabled", true);
  expect(screen.getByText("Vyberte způsob platby z nabídky OntOS.")).toBeTruthy();
  await user.click(screen.getByRole("radio", { name: /Bankovní převod/u }));
  expect(JSON.parse(sessionStorage.getItem("sf-checkout-v2") ?? "null").draft.paymentMethodId).toBe(
    "BANK_TRANSFER_ADVANCE",
  );
  await act(async () => {
    await user.click(screen.getByRole("button", { name: "Dodací údaje" }));
  });
  await waitFor(() => expect(window.location.pathname).toBe("/cs/kosik/dodaci-udaje"));
  await settleBrowser();
  expect(
    network.requests.some((request) => new URL(request.url).pathname === "/cs/kosik/dodaci-udaje"),
  ).toBe(true);
});
/** The names of the listed payment radios, in order. */
const paymentNames = () =>
  screen
    .getAllByRole("radio")
    .filter((radio) => radio.getAttribute("name") === "payment")
    .map((radio) => radio.closest("label")?.textContent ?? "");
it("offers cash at the store only with personal pickup and cash on delivery only with a carrier", async () => {
  pickupCheckout = true;
  const user = userEvent.setup();
  await renderStep(
    <NextRouter>
      <DeliveryPaymentStep />
    </NextRouter>,
  );
  await screen.findByRole("radio", { name: /Osobní odběr v prodejně/u });
  // Before a delivery is chosen every payment is listed.
  expect(paymentNames()).toHaveLength(3);
  // No card gateway is offered, so the step never promises one.
  expect(screen.getByText("Zvolený způsob platby se uloží k objednávce.")).toBeTruthy();
  expect(document.body.textContent).not.toContain("platební brán");
  await user.click(screen.getByRole("radio", { name: /Dobírka/u }));
  await user.click(screen.getByRole("radio", { name: /Osobní odběr v prodejně/u }));
  // Pickup drops dobírka and offers cash at the store; the dropped choice is no longer selected.
  expect(paymentNames()).toEqual([
    expect.stringContaining("Bankovní převod"),
    expect.stringContaining("Platba v prodejně při převzetí"),
  ]);
  expect(
    screen.getAllByRole<HTMLInputElement>("radio").filter((input) => input.checked),
  ).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Dodací údaje" })).toHaveProperty("disabled", true);
  expect(screen.getByText("Vyberte způsob platby z nabídky OntOS.")).toBeTruthy();
  await user.click(screen.getByRole("radio", { name: /Platba v prodejně při převzetí/u }));
  expect(storedDraft()).toMatchObject({
    deliveryId: "OSOBNI_ODBER",
    paymentMethodId: "CASH_AT_STORE",
  });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Dodací údaje" })).toHaveProperty("disabled", false),
  );
  // A carrier drops cash at the store again.
  await user.click(screen.getByRole("radio", { name: /PPL – doručení na adresu/u }));
  expect(paymentNames()).toEqual([
    expect.stringContaining("Bankovní převod"),
    expect.stringContaining("Dobírka (platba při převzetí)"),
  ]);
  expect(screen.getByRole("button", { name: "Dodací údaje" })).toHaveProperty("disabled", true);
});
it("names shipping and payment methods in the market's language by their code", async () => {
  browserAt(`${network.origin}/en/cart/shipping-payment`);
  await renderStep(
    <NextRouter>
      <DeliveryPaymentStep />
    </NextRouter>,
    {
      ...testMarket,
      countries: ["CZ"],
      currency: "EUR",
      formatLocale: "en",
      live: [],
      locale: "en",
      marketCode: "AKROS-EU",
    },
  );
  await screen.findByRole("radio", { name: /PPL – delivery to address/u });
  expect(screen.getAllByRole("radio").map((radio) => radio.closest("label")?.textContent)).toEqual([
    expect.stringContaining("PPL – delivery to address"),
    expect.stringContaining("Owner shipping"),
    expect.stringContaining("Bank transfer"),
    expect.stringContaining("Cash on delivery (pay on receipt)"),
    expect.stringContaining("Owner payment"),
  ]);
  expect(document.body.textContent).not.toMatch(/doručení|Bankovní|Dobírka/u);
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

it("takes a Slovak address with a note on the Slovak market", async () => {
  browserAt(`${network.origin}/sk/kosik/dodacie-udaje`);
  const user = userEvent.setup();
  await renderStep(
    <NextRouter>
      <AddressStep />
    </NextRouter>,
    {
      ...testMarket,
      countries: ["SK"],
      currency: "EUR",
      formatLocale: "sk-SK",
      live: [],
      locale: "sk",
      marketCode: "AKROS-SK",
    },
  );
  // The market's only country is the address country; Czechia is not offered.
  const country = screen.getByRole("combobox", { name: /^Krajina/u });
  expect(country.textContent).toContain("Slovensko");
  await user.click(country);
  expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Slovensko"]);
  await user.keyboard("{Escape}");
  await user.type(screen.getByLabelText(/E-mail/u), "zakaznik@example.test");
  await user.type(screen.getByLabelText(/^Meno/u), "Ján");
  await user.type(screen.getByLabelText(/^Priezvisko/u), "Novák");
  await user.type(screen.getByLabelText(/^Ulica/u), "Hlavná 1");
  await user.type(screen.getByLabelText(/^Mesto/u), "Bratislava");
  await user.type(screen.getByLabelText(/^PSČ/u), "811 01");
  await user.type(screen.getByRole("textbox", { name: /^Telefón/u }), "905 123 456");
  await user.type(
    screen.getByLabelText(/^Poznámka k objednávke/u),
    "Zazvoňte prosím dvakrát.{Enter}Ďakujem.",
  );
  await act(async () => {
    await user.click(screen.getByRole("button", { name: "Súhrn objednávky" }));
  });
  expect([...document.querySelectorAll('[aria-invalid="true"]')].map((field) => field.id)).toEqual(
    [],
  );
  await waitFor(() => expect(window.location.pathname).toBe("/sk/kosik/zhrnutie"));
  await settleBrowser();
  expect(storedDraft()).toMatchObject({
    billing: { country: "SK", phone: "+421905123456", postalCode: "811 01" },
    note: "Zazvoňte prosím dvakrát.\nĎakujem.",
  });
});
