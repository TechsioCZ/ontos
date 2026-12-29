import assert from "node:assert/strict";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { CartProvider } from "@/features/cart/cart-provider";
import { AddressStep } from "@/features/checkout/address-step";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";
import { ReviewStep } from "@/features/checkout/review-step";
import { CartQuoteProvider } from "@/ontos/cart-revalidation";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";
import { browserAt, serveHttp } from "../support/http";
import { NextRouter } from "../support/router";
import { renderStorefront } from "../support/storefront";

const billing = {
  city: "Praha",
  country: "CZ",
  firstName: "Jan",
  lastName: "Novák",
  phone: "+420777123456",
  postalCode: "11000",
  street: "Hlavní 10",
};

let configuredPickup = false;
let network: Awaited<ReturnType<typeof serveHttp>>;

beforeEach(async () => {
  configuredPickup = false;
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
        deliveryId: "OSOBNI_ODBER",
        email: "verified@example.test",
        paymentMethodId: "CASH_AT_STORE",
      },
      version: 1,
    }),
  );
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/account") {
      return Response.json({ account: null });
    }
    if (pathname === "/api/ontos/checkout") {
      return Response.json({
        paymentMethods: [
          {
            id: "CASH_AT_STORE",
            priceMinor: 0,
            shippingMethodIds: ["OSOBNI_ODBER"],
            title: "Platba v prodejně při převzetí",
          },
        ],
        shippingMethods: [
          {
            id: "OSOBNI_ODBER",
            pickupBranches: configuredPickup
              ? [
                  { code: "011", title: "Ostrava – Vítkovice" },
                  { code: "006", title: "Údlice" },
                ]
              : undefined,
            priceMinor: 0,
            title: "Osobní odběr",
          },
        ],
      });
    }
    if (pathname === "/api/ontos/cart") {
      const { cart } = await request.json();
      return Response.json({
        canCheckout: true,
        cart,
        issues: [],
        priceChanged: false,
        totals: { netMinor: 100, shippingMinor: 0, totalMinor: 121, totalVatMinor: 21 },
      });
    }
    return new Response(null, { status: 404 });
  });
  browserAt(`${network.origin}/cs/kosik/shrnuti`);
});

afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});

const renderReview = async () => {
  await act(async () => {
    renderStorefront(
      <NextRouter>
        <CartProvider>
          <CheckoutProvider>
            <CartQuoteProvider>
              <ReviewStep />
            </CartQuoteProvider>
          </CheckoutProvider>
        </CartProvider>
      </NextRouter>,
    );
  });
};

describe("checkout pickup review", () => {
  it("shows only the chosen branch for configured pickup", async () => {
    configuredPickup = true;
    sessionStorage.setItem(
      "sf-checkout-v2",
      JSON.stringify({
        draft: {
          ...createCheckoutDraft(),
          billing,
          deliveryId: "OSOBNI_ODBER",
          email: "verified@example.test",
          paymentMethodId: "CASH_AT_STORE",
          pickupBranch: "011",
          shipTogether: false,
        },
        version: 1,
      }),
    );
    await renderReview();
    const branch = await screen.findByText("Ostrava – Vítkovice");
    const section = branch.closest("section");
    assert.ok(section);
    expect(section.textContent).not.toContain("Údlice");
    expect(section.textContent).toContain(
      "Při přesunu zboží z jiné pobočky může příprava trvat o 1–2 dny déle.",
    );
    expect(section.textContent).toContain("Vyčkejte na výzvu");
    expect(section.textContent).toContain("Částečné dodání povoleno");
    expect(section.textContent).not.toContain("Hlavní 10");
  });
  it("shows the pickup stores instead of the customer delivery address", async () => {
    await renderReview();
    const heading = await waitFor(() => screen.getByRole("heading", { name: "Místo odběru" }));
    const section = heading.closest("section");
    assert.ok(section);
    const text = section.textContent ?? "";
    expect(text).toContain("Osobní odběr je možný v těchto prodejnách:");
    expect(text).toContain("Prodejní sklad Praha – Ďáblice");
    expect(text).toContain("Chřibská 207/41");
    expect(text).toContain("182 00 Praha 8 – Ďáblice");
    expect(text).toContain("Prodejní sklad Ostrava");
    expect(text).toContain("Odeslat objednávku najednou");
    expect(text).toContain("Prodejní sklad Chomutov – Údlice");
    expect(text).not.toContain("Hlavní 10");
    expect(screen.queryByRole("heading", { name: "Dodací údaje" })).toBeNull();

    const billingHeading = screen.getByRole("heading", { name: "Fakturační údaje" });
    const billingSection = billingHeading.closest("section");
    assert.ok(billingSection);
    expect(billingSection.textContent).toContain("Hlavní 10");

    const method = screen.getByText(/^Způsob dopravy – Osobní odběr/u).parentElement;
    assert.ok(method);
    expect(method.textContent).not.toContain("Hlavní 10");
  });

  it("asks only for the billing address when personal pickup is chosen", async () => {
    browserAt(`${network.origin}/cs/kosik/dodaci-udaje`);
    await act(async () => {
      renderStorefront(
        <NextRouter>
          <CartProvider>
            <CheckoutProvider>
              <CartQuoteProvider>
                <AddressStep />
              </CartQuoteProvider>
            </CheckoutProvider>
          </CartProvider>
        </NextRouter>,
      );
    });
    await waitFor(() =>
      expect(
        network.requests.some((request) => new URL(request.url).pathname === "/api/ontos/checkout"),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(screen.queryByText("Zboží chci doručit na jinou adresu než fakturační")).toBeNull(),
    );
    expect(screen.getByText("Fakturační adresa")).toBeTruthy();
  });
});
