import "next/dist/client/app-bootstrap";
import {
  defaultAkrosParcelSettings,
  quoteAkrosShipping,
} from "@app/merchandise-storefront-contracts/akros-shipping";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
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

let network: Awaited<ReturnType<typeof serveHttp>>;
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
  localStorage.clear();
  sessionStorage.clear();
});

/** Opens step 2 with PPL chosen for an earlier, allowed shipment; the owner now measures it as `measured`. */
const openDelivery = async (
  measured: Pick<CartState["lines"][number], "lengthMm" | "parcelWeightGrams">,
) => {
  const { lengthMm: _length, parcelWeightGrams: _weight, ...unmeasured } = line;
  const fresh = { ...unmeasured, ...measured };
  const refused =
    quoteAkrosShipping(
      { ...parcelTariffs.PPL, method: "PPL" },
      {
        discountedGoodsGrossMinor: 12_100,
        lines: [
          {
            lengthCm: fresh.lengthMm === undefined ? undefined : fresh.lengthMm / 10,
            quantity: 1,
            unitWeightGrams: fresh.parcelWeightGrams,
          },
        ],
      },
    ) === null;
  network = await serveHttp((request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/ontos/checkout") {
      return Response.json({
        parcelTariffs,
        paymentMethods: [],
        shippingMethods: ["PPL", "DPD"].map((id) => ({ id, priceMinor: 13_000, title: id })),
      });
    }
    if (pathname === "/api/ontos/cart") {
      return Response.json({
        canCheckout: !refused,
        cart: { lines: [fresh], version: 3 },
        issues: refused ? ["Zásilka překračuje limity dopravce."] : [],
        priceChanged: false,
        totals: refused
          ? null
          : { netMinor: 20_744, shippingMinor: 13_000, totalMinor: 25_100, totalVatMinor: 4356 },
      });
    }
    return new Response(null, { status: 404 });
  });
  browserAt(`${network.origin}/cs/kosik/doprava-platba`);
  localStorage.setItem("akros-demo-cart-v3", JSON.stringify({ lines: [line], version: 3 }));
  sessionStorage.setItem(
    "sf-checkout-v2",
    JSON.stringify({ draft: { ...createCheckoutDraft(), deliveryId: "PPL" }, version: 1 }),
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
const offered = () => screen.getAllByRole<HTMLInputElement>("radio").map(({ value }) => value);

it.each([
  ["99 cm", { lengthMm: 990, parcelWeightGrams: 1000 }],
  ["100 cm", { lengthMm: 1000, parcelWeightGrams: 1000 }],
  ["19.9 kg", { lengthMm: 500, parcelWeightGrams: 19_900 }],
  ["20 kg", { lengthMm: 500, parcelWeightGrams: 20_000 }],
])("keeps the chosen carrier for a shipment of %s within its limit", async (_case, measured) => {
  await openDelivery(measured);
  expect(offered()).toEqual(["PPL", "DPD"]);
});

it.each([
  ["101 cm", { lengthMm: 1010, parcelWeightGrams: 1000 }],
  ["20.1 kg", { lengthMm: 500, parcelWeightGrams: 20_100 }],
  ["101 cm and an unknown weight", { lengthMm: 1010 }],
  ["20.1 kg and an unknown length", { parcelWeightGrams: 20_100 }],
])("withdraws only the chosen carrier once the shipment measures %s", async (_case, measured) => {
  await openDelivery(measured);
  expect(offered()).toEqual(["DPD"]);
});
