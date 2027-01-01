import "next/dist/client/app-bootstrap";
import assert from "node:assert/strict";
import {
  defaultAkrosParcelSettings,
  quoteAkrosShipping,
} from "@app/merchandise-storefront-contracts/akros-shipping";
import { act, cleanup, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "@rstest/core";
import { CartProvider } from "@/features/cart/cart-provider";
import type { CartState } from "@/features/cart/cart-state";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";
import { createCheckoutDraft } from "@/features/checkout/checkout-state";
import { DeliveryPaymentStep } from "@/features/checkout/delivery-payment-step";
import { CartQuoteProvider } from "@/ontos/cart-revalidation";
import { settleBrowser } from "../support/browser";
import { browserAt, serveHttp } from "../support/http";
import { NextRouter } from "../support/router";
import { renderStorefront } from "../support/storefront";

const parcelTariffs = {
  ...defaultAkrosParcelSettings,
  PPL: { ...defaultAkrosParcelSettings.PPL, maxLengthCm: 100, maxWeightGrams: 20_000 },
};
const line: CartState["lines"][number] = {
  imageAlt: "Tyč",
  imageSrc: "/s.jpg",
  lengthMm: 500,
  minimumQuantity: 1,
  name: "Tyč",
  parcelWeightGrams: 1000,
  priceExcludingVatMinor: 10_000,
  priceMinor: 12_100,
  productId: "p",
  quantity: 1,
  sku: "s",
  slug: "p",
  stockCount: 100,
  unit: "ks",
  vatRate: 21,
};

type Measured = Pick<CartState["lines"][number], "lengthMm" | "parcelWeightGrams"> & {
  quantity?: number;
};

let network: Awaited<ReturnType<typeof serveHttp>>;
/** The owner's answer to a cart check; a test replaces it to change what OntOS says next. */
let answerCart: (deliveryId: string) => Response | Promise<Response>;
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
  localStorage.clear();
  sessionStorage.clear();
});

/** The owner's verdict on PPL for the shipment as `measured`, by the owner's own shipping rule. */
const verdictOn = (measured: Measured) => {
  const { lengthMm: _length, parcelWeightGrams: _weight, ...unmeasured } = line;
  const fresh = { ...unmeasured, ...measured };
  const goodsMinor = 12_100 * fresh.quantity;
  const refused =
    quoteAkrosShipping(
      { ...parcelTariffs.PPL, method: "PPL" },
      {
        discountedGoodsGrossMinor: goodsMinor,
        lines: [
          {
            lengthCm: fresh.lengthMm === undefined ? undefined : fresh.lengthMm / 10,
            quantity: fresh.quantity,
            unitWeightGrams: fresh.parcelWeightGrams,
          },
        ],
      },
    ) === null;
  const totalMinor = goodsMinor + 13_000;
  const netMinor = Math.round(totalMinor / 1.21);
  return {
    canCheckout: !refused,
    cart: { lines: [fresh], version: 3 },
    issues: refused ? ["Zásilka překračuje limity dopravce."] : [],
    priceChanged: false,
    totals: refused
      ? null
      : { netMinor, shippingMinor: 13_000, totalMinor, totalVatMinor: totalMinor - netMinor },
  };
};

/** Opens step 2 with PPL chosen for an earlier, allowed shipment; the owner now measures it as `measured`. */
const openDelivery = async (measured: Measured) => {
  answerCart = () => Response.json(verdictOn(measured));
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/checkout") {
      return Response.json({
        parcelTariffs,
        paymentMethods: [
          {
            id: "BANK_TRANSFER_ADVANCE",
            priceMinor: 0,
            shippingMethodIds: ["PPL", "DPD"],
            title: "Bankovní převod",
          },
        ],
        shippingMethods: ["PPL", "DPD"].map((id) => ({ id, priceMinor: 13_000, title: id })),
      });
    }
    if (pathname === "/api/ontos/cart") {
      const { deliveryId } = await request.json();
      return await answerCart(deliveryId);
    }
    return new Response(null, { status: 404 });
  });
  browserAt(`${network.origin}/cs/kosik/doprava-platba`);
  localStorage.setItem(
    "akros-demo-cart-v3",
    JSON.stringify({
      lines: [{ ...line, quantity: measured.quantity ?? line.quantity }],
      version: 3,
    }),
  );
  sessionStorage.setItem(
    "sf-checkout-v2",
    JSON.stringify({
      draft: {
        ...createCheckoutDraft(),
        deliveryId: "PPL",
        paymentMethodId: "BANK_TRANSFER_ADVANCE",
      },
      version: 1,
    }),
  );
  await act(async () => {
    renderStorefront(
      <NextRouter>
        <CartProvider>
          <CheckoutProvider>
            <CartQuoteProvider>
              <DeliveryPaymentStep />
            </CartQuoteProvider>
          </CheckoutProvider>
        </CartProvider>
      </NextRouter>,
    );
  });
  await waitFor(() =>
    expect(network.requests.map(({ url }) => new URL(url).pathname)).toContain("/api/ontos/cart"),
  );
  await network.idle();
  await settleBrowser();
};
const required = <E extends Element>(selector: string) => {
  const element = document.querySelector<E>(selector);
  assert.ok(element, selector);
  return element;
};
const offered = () =>
  within(required<HTMLElement>('section[aria-labelledby="delivery-title"]'))
    .getAllByRole<HTMLInputElement>("radio")
    .map(({ value }) => value);
const continueBlocked = () => required<HTMLButtonElement>('button[type="submit"]').disabled;
const returnToTab = () =>
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });

it.each([
  ["99 cm", { lengthMm: 990, parcelWeightGrams: 1000 }],
  ["100 cm", { lengthMm: 1000, parcelWeightGrams: 1000 }],
  ["19.9 kg", { lengthMm: 500, parcelWeightGrams: 19_900 }],
  ["20 kg", { lengthMm: 500, parcelWeightGrams: 20_000 }],
  ["4 pieces of 5 kg", { lengthMm: 500, parcelWeightGrams: 5000, quantity: 4 }],
])("keeps the chosen carrier for a shipment of %s within its limit", async (_case, measured) => {
  await openDelivery(measured);
  expect(offered()).toEqual(["PPL", "DPD"]);
  expect(continueBlocked()).toBe(false);
});

it.each([
  ["101 cm", { lengthMm: 1010, parcelWeightGrams: 1000 }],
  ["20.1 kg", { lengthMm: 500, parcelWeightGrams: 20_100 }],
  ["5 pieces of 5 kg", { lengthMm: 500, parcelWeightGrams: 5000, quantity: 5 }],
  ["101 cm and an unknown weight", { lengthMm: 1010 }],
  ["20.1 kg and an unknown length", { parcelWeightGrams: 20_100 }],
])("withdraws only the chosen carrier once the shipment measures %s", async (_case, measured) => {
  await openDelivery(measured);
  expect(offered()).toEqual(["DPD"]);
  expect(continueBlocked()).toBe(true);
});

it("returns a withdrawn carrier only on a verdict that measures the shipment within its limit", async () => {
  const fits = { lengthMm: 990, parcelWeightGrams: 1000 };
  await openDelivery({ lengthMm: 1010, parcelWeightGrams: 1000 });
  expect(offered()).toEqual(["DPD"]);
  // A failed check changes no measurement, even when its body carries one.
  answerCart = () => Response.json(verdictOn(fits), { status: 503 });
  returnToTab();
  await network.idle();
  expect(offered()).toEqual(["DPD"]);
  expect(continueBlocked()).toBe(true);
  answerCart = () => Response.json(verdictOn(fits));
  returnToTab();
  await waitFor(() => expect(offered()).toEqual(["PPL", "DPD"]));
  await waitFor(() => expect(continueBlocked()).toBe(false));
});

it("does not let a late confirmation of the previous carrier unlock the refused new one", async () => {
  const fits = { lengthMm: 500, parcelWeightGrams: 1000 };
  const held = Promise.withResolvers<null>();
  const asked: string[] = [];
  await openDelivery(fits);
  expect(continueBlocked()).toBe(false);
  answerCart = async (deliveryId) => {
    asked.push(deliveryId);
    if (deliveryId === "PPL") {
      await held.promise;
      return Response.json(verdictOn(fits));
    }
    return Response.json({
      ...verdictOn(fits),
      canCheckout: false,
      issues: ["DPD teď nelze objednat."],
      totals: null,
    });
  };
  try {
    returnToTab();
    await waitFor(() => expect(asked).toEqual(["PPL"]));
    expect(continueBlocked()).toBe(true);
    await userEvent.click(required('input[type="radio"][value="DPD"]'));
    await waitFor(() => expect(asked).toEqual(["PPL", "DPD"]));
  } finally {
    held.resolve(null);
  }
  await network.idle();
  expect(continueBlocked()).toBe(true);
  expect(required<HTMLInputElement>('input[type="radio"][value="DPD"]').checked).toBe(true);
});
