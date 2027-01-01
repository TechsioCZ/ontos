import { ReadableStream } from "node:stream/web";
import { useLayoutEffect } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, rstest } from "@rstest/core";
import { ProductOffers, useOfferGeneration } from "@/components/product-offers";
import type { OfferSections } from "@/components/product-offers";
import { VariantSelectionDialog } from "@/components/variant-selection-dialog";
import { resetCustomerData } from "@/features/cart/reset-customer-data";
import { cs } from "@/i18n/cs";
import type { CatalogProductVariant } from "@/ontos/catalog-types";
import { fixtureCatalog, fixtureProducts } from "../support/catalog-fixture";
import { browserAt } from "../support/http";
import { StorefrontProviders } from "../support/storefront";

const originalInterceptor = window.happyDOM.settings.fetch.interceptor;
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
afterEach(() => {
  if (actEnvironment) {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
  }
  cleanup();
  window.happyDOM.settings.fetch.interceptor = originalInterceptor;
});

const [fixture] = fixtureProducts;
if (fixture === undefined) {
  throw new Error("The form needs a fixture product");
}
const rowsAt = (priceMinor: number): CatalogProductVariant[] => [
  {
    id: "item-2",
    isAction: false,
    isNew: false,
    isRecommended: false,
    isSale: false,
    label: "M 2 × 5",
    minimumQuantity: 10,
    parameters: [],
    priceMinor,
    priceTiers: [],
    sku: "SKU-2",
    sourceId: "2",
    stockCount: 1000,
    unit: "ks",
  },
];

/** Tells when a sign-out is on the page, before React cleans up the effects it ends. */
const SignedOut = ({ onCommit }: { onCommit: () => void }) => {
  const { asGuest } = useOfferGeneration();
  useLayoutEffect(() => {
    if (asGuest) {
      onCommit();
    }
  }, [asGuest, onCommit]);
  return null;
};

it("drops a chooser's accepted customer prices that are decoded just after the sign-out is shown", async () => {
  const decoding = Promise.withResolvers<null>();
  const credentials: string[] = [];
  const lastByte = Promise.withResolvers<null>();
  window.happyDOM.settings.fetch.interceptor = {
    beforeAsyncRequest: async ({ request, window: browser }) => {
      credentials.push(request.credentials);
      const own = credentials.length === 1;
      if (credentials.length === 2) {
        // No guest's answer covers up what the chooser kept.
        return new browser.Response(null, { status: 503 });
      }
      const body = new TextEncoder().encode(
        JSON.stringify({
          product: fixtureCatalog.toProductSummary(fixture),
          variants: rowsAt(own ? 847 : 1100),
        }),
      );
      const stream = new ReadableStream<Uint8Array>({
        start: async (controller) => {
          controller.enqueue(body);
          if (own) {
            decoding.resolve(null);
            await lastByte.promise;
          }
          controller.close();
        },
      });
      return new browser.Response(stream);
    },
  };
  browserAt("http://localhost/cs/produkt/product");
  const offer = Promise.withResolvers<OfferSections>();
  const load = async () => await offer.promise;
  const onCommit = () => lastByte.resolve(null);
  render(
    <StorefrontProviders>
      <ProductOffers loadAction={load}>
        <SignedOut onCommit={onCommit} />
        <VariantSelectionDialog
          confirmLabel="Confirm"
          finalFocusEl={() => null}
          initialSelection={["item-2"]}
          onClose={() => {}}
          onConfirm={() => {}}
          productId={fixture.id}
          productName={fixture.name}
          slug="product"
          title="Choose"
        />
      </ProductOffers>
    </StorefrontProviders>,
  );
  // The response is accepted and its body is being read.
  await act(async () => {
    await decoding.promise;
    await rstest.waitFor(() => expect(credentials).toEqual(["same-origin"]));
  });
  // From here React schedules its work as in the browser; `act` would clean up before the answer is decoded.
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: false,
    writable: true,
  });
  resetCustomerData(null, null);
  await screen.findByRole("alert");
  expect(credentials).toEqual(["same-origin", "omit"]);
  expect(document.body.textContent).not.toContain("8,47");
  expect(screen.getByRole("button", { name: "Confirm" })).toHaveProperty("disabled", true);
  // The choice carries no price: it is still there once the guest's prices are.
  screen.getByRole("button", { name: cs.variants.retry }).click();
  await screen.findByText(/11,00/u, { selector: ".sf-favorites-price span" });
  expect(screen.getByRole("checkbox", { name: /SKU-2/u })).toHaveProperty("checked", true);
  expect(credentials).toEqual(["same-origin", "omit", "omit"]);
});
