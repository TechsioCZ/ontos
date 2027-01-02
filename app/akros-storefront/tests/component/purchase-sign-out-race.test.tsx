import { ReadableStream } from "node:stream/web";
import { useLayoutEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, rstest } from "@rstest/core";
import { OfferSlot, ProductOffers, useOfferGeneration } from "@/components/product-offers";
import type { OfferSections } from "@/components/product-offers";
import { CartProvider } from "@/features/cart/cart-provider";
import { ProductPurchaseForm } from "@/features/cart/product-purchase-form";
import { ProductVariantsProvider } from "@/features/cart/product-variants-context";
import { resetCustomerData } from "@/features/cart/reset-customer-data";
import { getVariantRangeFilters } from "@app/merchandise-storefront-contracts/variant-ranges";
import { toFilterBounds } from "@/lib/product-variant-table";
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
const product = { ...fixture, name: "ŠROUBY SYNTETICKÉ", slug: "product" };
const rowsAt = (priceMinor: number): CatalogProductVariant[] =>
  [2, 3, 4].map((size) => ({
    id: `item-${size}`,
    isAction: false,
    isNew: false,
    isRecommended: false,
    isSale: false,
    label: `M ${size} × 5`,
    minimumQuantity: 10,
    orderQuantityMode: "MINIMUM_MULTIPLE",
    parameters: [],
    priceMinor,
    priceTiers: [],
    sku: `SKU-${size}`,
    sourceId: String(size),
    stockCount: 1000,
    unit: "ks",
  }));
const publicRows = rowsAt(1210);
const variantPage = {
  filters: getVariantRangeFilters(product, publicRows).map(toFilterBounds),
  matching: 3,
  total: 3,
};
const firstPrice = () => document.querySelector(".sf-variant-row__price")?.textContent;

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

it("drops a customer's accepted rows that are decoded just after the sign-out is shown", async () => {
  const decoding = Promise.withResolvers<null>();
  const credentials: string[] = [];
  const lastByte = Promise.withResolvers<null>();
  window.happyDOM.settings.fetch.interceptor = {
    beforeAsyncRequest: async ({ request, window: browser }) => {
      credentials.push(request.credentials);
      const own = credentials.length === 1;
      const body = new TextEncoder().encode(
        JSON.stringify({
          product: fixtureCatalog.toProductSummary(product),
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
      return await Promise.resolve(new browser.Response(stream));
    },
  };
  browserAt("http://localhost/cs/produkt/product");
  const offer = Promise.withResolvers<OfferSections>();
  const load = async () => await offer.promise;
  const onCommit = () => lastByte.resolve(null);
  render(
    <StorefrontProviders>
      <CartProvider storage={null}>
        <ProductOffers loadAction={load}>
          <SignedOut onCommit={onCommit} />
          <ProductVariantsProvider slug="product">
            <OfferSlot name="variants">
              <ProductPurchaseForm
                product={product}
                variantPage={variantPage}
                variants={publicRows}
              />
            </OfferSlot>
          </ProductVariantsProvider>
        </ProductOffers>
      </CartProvider>
    </StorefrontProviders>,
  );
  fireEvent.keyDown(screen.getAllByRole("slider")[1], { key: "ArrowLeft" });
  // The response is accepted and its body is being read.
  await act(async () => {
    await decoding.promise;
    await rstest.waitFor(() => expect(credentials).toEqual(["same-origin"]));
  });
  expect(firstPrice()).toContain("12,10");
  // From here React schedules its work as in the browser; `act` would clean up before the answer is decoded.
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: false,
    writable: true,
  });
  resetCustomerData(null, null);
  // The shopper's filter still stands, so a guest's rows are read for it.
  await rstest.waitFor(() => expect(firstPrice()).not.toContain("12,10"));
  expect(firstPrice()).toContain("11,00");
  expect(credentials).toEqual(["same-origin", "omit"]);
});
