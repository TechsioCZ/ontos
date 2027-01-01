import assert from "node:assert/strict";
import { renderStorefront, StorefrontProviders } from "../support/storefront";
import { testMarket } from "../support/market-fixture";
import type { ClientMarket } from "@/ontos/market-context";
import { settleBrowser } from "../support/browser";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "next/dist/client/app-bootstrap";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { publicAppRouterInstance } from "next/dist/client/components/app-router-instance";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { CartProvider } from "@/features/cart/cart-provider";
import type { CartState } from "@/features/cart/cart-state";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";
import { CartQuoteProvider } from "@/ontos/cart-revalidation";
import { DeliveryPaymentStep } from "@/features/checkout/delivery-payment-step";
import { AddressStep } from "@/features/checkout/address-step";
import type { SavedAddresses } from "@/features/checkout/saved-checkout-address";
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
      return Response.json({
        account: signedIn ? { email: "customer@example.test", id: "customer" } : null,
        state: signedIn ? "authenticated" : "anonymous",
      });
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
const renderStep = async (child: ReactNode, market?: ClientMarket, cart?: CartState) => {
  if (cart !== undefined) {
    localStorage.setItem("akros-demo-cart-v3", JSON.stringify(cart));
  }
  await act(async () => {
    renderStorefront(
      <CartProvider storage={cart === undefined ? null : undefined}>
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
const field = (id: string) => {
  const element = document.querySelector(`#${id}`);
  assert.ok(element);
  return element;
};
const method = (value: string) => {
  const radio = document.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`);
  assert.ok(radio);
  return radio;
};
const submit = () => {
  const button = document.querySelector<HTMLButtonElement>(
    'button[data-sf-checkout-action][type="submit"]',
  );
  assert.ok(button);
  return button;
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
  const radio = await waitFor(() => method("PPL"));
  expect(screen.getAllByRole("radio")).toHaveLength(5);
  // Payment is an explicit choice, like shipping: nothing is pre-selected.
  expect(
    screen.getAllByRole<HTMLInputElement>("radio").filter((input) => input.checked),
  ).toHaveLength(0);
  expect(screen.queryByRole("combobox")).toBeNull();
  await user.click(radio);
  expect(storedDraft().deliveryId).toBe("PPL");
  const next = submit();
  expect(next).toHaveProperty("disabled", true);
  await user.click(method("BANK_TRANSFER_ADVANCE"));
  expect(storedDraft().paymentMethodId).toBe("BANK_TRANSFER_ADVANCE");
  await act(async () => {
    await user.click(submit());
  });
  await waitFor(() => expect(window.location.pathname).toBe("/cs/kosik/dodaci-udaje"));
  await settleBrowser();
  expect(
    network.requests.some((request) => new URL(request.url).pathname === "/cs/kosik/dodaci-udaje"),
  ).toBe(true);
});
const paymentIds = () =>
  screen
    .getAllByRole("radio")
    .filter((radio) => radio.getAttribute("name") === "payment")
    .map((radio) => radio.getAttribute("value"));
it("offers cash at the store only with personal pickup and cash on delivery only with a carrier", async () => {
  pickupCheckout = true;
  const user = userEvent.setup();
  await renderStep(
    <NextRouter>
      <DeliveryPaymentStep />
    </NextRouter>,
  );
  await waitFor(() => method("OSOBNI_ODBER"));
  // Before a delivery is chosen every payment is listed.
  expect(paymentIds()).toHaveLength(3);
  await user.click(method("CASH_ON_DELIVERY"));
  await user.click(method("OSOBNI_ODBER"));
  // Pickup drops dobírka and offers cash at the store; the dropped choice is no longer selected.
  expect(paymentIds()).toEqual(["BANK_TRANSFER_ADVANCE", "CASH_AT_STORE"]);
  expect(
    screen.getAllByRole<HTMLInputElement>("radio").filter((input) => input.checked),
  ).toHaveLength(1);
  expect(submit()).toHaveProperty("disabled", true);
  await user.click(method("CASH_AT_STORE"));
  expect(storedDraft()).toMatchObject({
    deliveryId: "OSOBNI_ODBER",
    paymentMethodId: "CASH_AT_STORE",
  });
  await waitFor(() => expect(submit()).toHaveProperty("disabled", false));
  // A carrier drops cash at the store again.
  await user.click(method("PPL"));
  expect(paymentIds()).toEqual(["BANK_TRANSFER_ADVANCE", "CASH_ON_DELIVERY"]);
  expect(submit()).toHaveProperty("disabled", true);
});
it("shows initially empty editable addresses and blocks incomplete delivery data", async () => {
  const user = userEvent.setup();
  await renderStep(
    <AppRouterContext.Provider value={publicAppRouterInstance}>
      <AddressStep />
    </AppRouterContext.Provider>,
  );
  const email = field("checkout-email");
  expect(email).toHaveProperty("value", "");
  const initialPath = window.location.pathname;
  await user.click(submit());
  expect(email.getAttribute("aria-invalid")).toBe("true");
  await settleBrowser();
  expect(window.location.pathname).toBe(initialPath);
  expect(
    network.requests.some((request) => new URL(request.url).pathname === "/cs/kosik/shrnuti"),
  ).toBe(false);
  await user.type(email, "entered@example.test");
  expect(storedDraft().email).toBe("entered@example.test");
});

it("applies the selected saved billing address to the checkout form", async () => {
  signedIn = true;
  const user = userEvent.setup();
  await renderStep(
    <AppRouterContext.Provider value={publicAppRouterInstance}>
      <AddressStep
        addresses={Promise.resolve([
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
        ])}
      />
    </AppRouterContext.Provider>,
  );
  const select = await waitFor(() => {
    const trigger = document.querySelector('[role="combobox"][id*="saved-address-billing"]');
    assert.ok(trigger);
    return trigger;
  });
  await user.click(select);
  expect(screen.getAllByRole("option")).toHaveLength(2);
  await user.click(screen.getAllByRole("option")[1]);
  expect(
    document.querySelector('[data-address-field="billing-street"] [role="combobox"]'),
  ).toHaveProperty("value", "Smetanova 22");
  expect(document.querySelector("#billing-city")).toHaveProperty("value", "Brno");
  expect(document.querySelector("#billing-postalCode")).toHaveProperty("value", "602 00");
});

it("lets a signed-in customer type while the saved addresses are still on their way", async () => {
  signedIn = true;
  const user = userEvent.setup();
  const book = Promise.withResolvers<Awaited<SavedAddresses>>();
  await renderStep(
    <AppRouterContext.Provider value={publicAppRouterInstance}>
      <AddressStep addresses={book.promise} />
    </AppRouterContext.Provider>,
  );
  await waitFor(() =>
    expect(field("checkout-email")).toHaveProperty("value", "customer@example.test"),
  );
  const city = field("billing-city");
  await user.type(city, "Br");
  await act(async () => {
    book.resolve([
      {
        city: "Praha",
        country: "CZ",
        id: "billing-prague",
        postalCode: "102 00",
        purposes: ["BILLING"],
        street: "Javorová 18",
      },
    ]);
  });
  await waitFor(() =>
    assert.ok(document.querySelector('[role="combobox"][id*="saved-address-billing"]')),
  );
  // The same field keeps the focus and the text.
  expect(field("billing-city")).toBe(city);
  expect(document.activeElement).toBe(city);
  await user.keyboard("no");
  expect(city).toHaveProperty("value", "Brno");
});

it("explains invalid delivery details in Slovak, then accepts the corrected address and note", async () => {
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
      locale: "sk",
      marketCode: "AKROS-SK",
    },
  );
  expect(screen.getByRole("heading", { name: "Dodacie údaje" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Súhrn objednávky" }));
  expect(await screen.findByText("Zadajte platný e-mail.")).toBeTruthy();
  const email = field("checkout-email");
  expect(email.getAttribute("aria-invalid")).toBe("true");
  await waitFor(() => expect(document.activeElement).toBe(email));
  // The market's only country is the address country; Czechia is not offered.
  const country = document.querySelector('[role="combobox"][id*="billing-country"]');
  assert.ok(country);
  await user.click(country);
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await user.keyboard("{Escape}");
  await user.type(email, "zakaznik@example.test");
  expect(screen.queryByText("Zadajte platný e-mail.")).toBeNull();
  await user.type(field("billing-firstName"), "Ján");
  await user.type(field("billing-lastName"), "Novák");
  await user.type(field("billing-street"), "Hlavná 1");
  await user.type(field("billing-city"), "Bratislava");
  await user.type(field("billing-postalCode"), "811 01");
  const phone = document.querySelector('input[type="tel"][id="billing-phone-input"]');
  assert.ok(phone);
  await user.type(phone, "905 123 456");
  await user.type(field("checkout-note"), "Zazvoňte prosím dvakrát.{Enter}Ďakujem.");
  await act(async () => {
    await user.click(submit());
  });
  expect(
    [...document.querySelectorAll('[aria-invalid="true"]')].map((invalid) => invalid.id),
  ).toEqual([]);
  await waitFor(() => expect(window.location.pathname).toBe("/sk/kosik/zhrnutie"));
  await settleBrowser();
  expect(storedDraft()).toMatchObject({
    billing: { country: "SK", phone: "+421905123456", postalCode: "811 01" },
    note: "Zazvoňte prosím dvakrát.\nĎakujem.",
  });
});

const noteCustomers = [
  { business: false, label: "guest", signedIn: false },
  { business: false, label: "B2C", signedIn: true },
  { business: true, label: "B2B", signedIn: true },
] as const;

it.each(noteCustomers)(
  "limits the order note to 160 characters with a counter and warning for $label",
  async ({ business, signedIn: customerSignedIn }) => {
    signedIn = customerSignedIn;
    const user = userEvent.setup();
    await renderStep(
      <AppRouterContext.Provider value={publicAppRouterInstance}>
        <AddressStep />
      </AppRouterContext.Provider>,
      business ? { ...testMarket, business: true } : undefined,
    );
    const note = document.querySelector<HTMLTextAreaElement>("#checkout-note");
    assert.ok(note);
    expect(note.maxLength).toBe(160);
    const czech = "ěščřžýáíéůú";
    const text = (length: number) =>
      czech.repeat(Math.ceil(length / czech.length)).slice(0, length);

    fireEvent.change(note, { target: { value: text(144) } });
    expect(note.value).toBe(text(144));
    expect(screen.queryByText("144/160")).toBeNull();
    expect(screen.queryByText("Dosáhli jste limitu.")).toBeNull();

    fireEvent.change(note, { target: { value: text(145) } });
    expect(screen.getByText("145/160")).toBeTruthy();
    expect(screen.queryByText("Dosáhli jste limitu.")).toBeNull();

    fireEvent.change(note, { target: { value: text(159) } });
    expect(screen.getByText("159/160")).toBeTruthy();
    expect(screen.queryByText("Dosáhli jste limitu.")).toBeNull();

    const text159 = text(159);
    const atLimit = `${text159}X`;
    note.focus();
    note.setSelectionRange(text159.length, text159.length);
    await user.keyboard("X");
    expect(note.value).toBe(atLimit);
    expect(screen.getByText("160/160")).toBeTruthy();
    expect(screen.getByText("Dosáhli jste limitu.")).toBeTruthy();

    await user.keyboard("X");
    expect(note.value).toBe(atLimit);

    fireEvent.change(note, { target: { value: text159 } });
    expect(note.value).toBe(text159);
    expect(screen.getByText("159/160")).toBeTruthy();
    expect(screen.queryByText("Dosáhli jste limitu.")).toBeNull();

    fireEvent.change(note, { target: { value: `${text(160)}X` } });
    expect(note.value).toBe(text(160));
    expect(screen.getByText("160/160")).toBeTruthy();
    expect(screen.getByText("Dosáhli jste limitu.")).toBeTruthy();

    const overlong = `${"1234567890".repeat(16)}X`;
    fireEvent.change(note, { target: { value: "" } });
    note.focus();
    await user.paste(overlong);
    expect(note.value).toBe("1234567890".repeat(16));
    expect(screen.getByText("160/160")).toBeTruthy();
    expect(screen.getByText("Dosáhli jste limitu.")).toBeTruthy();
    expect(storedDraft().note).toBe("1234567890".repeat(16));

    fireEvent.change(note, { target: { value: text(144) } });
    expect(note.value).toBe(text(144));
    expect(screen.queryByText(/\/160/u)).toBeNull();
    expect(screen.queryByText("Dosáhli jste limitu.")).toBeNull();
  },
);

const mainNoteText = (length: number) => "m".repeat(length);

const cuttingCart: CartState = {
  lines: [
    {
      imageAlt: "",
      imageSrc: "",
      minimumQuantity: 1,
      name: "Kulatina",
      priceExcludingVatMinor: 10_000,
      priceMinor: 12_100,
      productId: "rod",
      quantity: 2,
      sku: "ROD-110",
      slug: "rod",
      stockCount: 10,
      unit: "m",
      variantId: "110",
      vatRate: 21,
    },
  ],
  version: 3,
};

it("counts and clamps the serialized order note together with cutting notes", async () => {
  const user = userEvent.setup();
  await renderStep(
    <AppRouterContext.Provider value={publicAppRouterInstance}>
      <AddressStep />
    </AppRouterContext.Provider>,
    undefined,
    cuttingCart,
  );
  const note = document.querySelector<HTMLTextAreaElement>("#checkout-note");
  assert.ok(note);
  const cutting = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /ROD-110/u });
  const prefix = "Řezání [ROD-110, 2 m]: ";
  const request = "2 × 500 mm";
  const mainBudget = 160 - 1 - prefix.length - request.length;
  const cuttingBudget = 160 - 111 - 1 - prefix.length;

  fireEvent.change(note, { target: { value: mainNoteText(111) } });
  expect(screen.queryByText(/\/160/u)).toBeNull();
  expect(note.maxLength).toBe(160);

  fireEvent.change(cutting, { target: { value: request } });
  expect(cutting.value).toBe(request);
  expect(note.maxLength).toBe(mainBudget);
  expect(cutting.maxLength).toBe(cuttingBudget);
  expect(screen.getByText("145/160")).toBeTruthy();
  expect(screen.queryByText("Dosáhli jste limitu.")).toBeNull();

  fireEvent.change(note, { target: { value: mainNoteText(125) } });
  expect(screen.getByText("159/160")).toBeTruthy();
  expect(screen.queryByText("Dosáhli jste limitu.")).toBeNull();

  fireEvent.change(note, { target: { value: mainNoteText(126) } });
  expect(screen.getByText("160/160")).toBeTruthy();
  expect(screen.getByText("Dosáhli jste limitu.")).toBeTruthy();
  expect(cutting.maxLength).toBe(request.length);

  fireEvent.change(note, { target: { value: mainNoteText(200) } });
  expect(note.value).toBe(mainNoteText(mainBudget));

  fireEvent.change(note, { target: { value: "" } });
  expect(screen.queryByText(/\/160/u)).toBeNull();
  note.focus();
  await user.paste("P".repeat(200));
  expect(note.value).toBe("P".repeat(mainBudget));
  expect(screen.getByText("160/160")).toBeTruthy();
  expect(screen.getByText("Dosáhli jste limitu.")).toBeTruthy();

  fireEvent.change(cutting, { target: { value: "C".repeat(100) } });
  expect(cutting.value).toBe("C".repeat(request.length));
  expect(note.value).toBe("P".repeat(mainBudget));
  expect(screen.getByText("160/160")).toBeTruthy();

  fireEvent.change(cutting, { target: { value: "" } });
  expect(screen.queryByText(/\/160/u)).toBeNull();
  cutting.focus();
  await user.paste("Q".repeat(100));
  expect(cutting.value).toBe("Q".repeat(request.length));
  expect(screen.getByText("160/160")).toBeTruthy();

  fireEvent.change(note, { target: { value: "P".repeat(125) } });
  expect(screen.getByText("159/160")).toBeTruthy();
  expect(screen.queryByText("Dosáhli jste limitu.")).toBeNull();

  fireEvent.change(note, { target: { value: "P".repeat(110) } });
  expect(screen.queryByText(/\/160/u)).toBeNull();
  expect(screen.queryByText("Dosáhli jste limitu.")).toBeNull();

  fireEvent.change(cutting, { target: { value: "" } });
  expect(note.value).toBe("P".repeat(110));
  expect(screen.queryByText(/\/160/u)).toBeNull();
});
