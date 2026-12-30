import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";
import { OfferSlot, ProductOffers } from "@/components/product-offers";
import type { OfferSections } from "@/components/product-offers";
import { resetCustomerData } from "@/features/cart/reset-customer-data";

afterEach(cleanup);
const view = (loadAction: () => Promise<OfferSections>) => (
  <ProductOffers loadAction={loadAction}>
    <main>
      <button type="button">Gallery</button>
      <OfferSlot name="variants">Loading</OfferSlot>
    </main>
  </ProductOffers>
);

it("fills only the current offer slots and discards a late answer after sign-out", async () => {
  const first = Promise.withResolvers<OfferSections>();
  const second = Promise.withResolvers<OfferSections>();
  const { rerender } = render(view(async () => await first.promise));
  const gallery = screen.getByRole("button");
  expect(screen.getByText("Loading")).toBeTruthy();
  const sections = { buying: null, print: null, recommendations: null, variants: "Own price" };
  await act(async () => {
    first.resolve(sections);
    await first.promise;
  });
  expect(screen.getByText("Own price")).toBeTruthy();
  rerender(view(async () => await second.promise));
  expect(screen.queryByText("Own price")).toBeNull();
  await act(async () => {
    resetCustomerData(null, null);
    second.resolve(sections);
    await second.promise;
  });
  expect(screen.queryByText("Own price")).toBeNull();
  expect(screen.getByRole("button")).toBe(gallery);
});
