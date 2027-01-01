import { describe, expect, it } from "@rstest/core";
import { productStructuredOffers } from "@/lib/product-structured-offers";
import { fixtureProducts } from "../support/catalog-fixture";

const group = fixtureProducts.find(({ detail }) => detail.variants.length > 2);
if (group === undefined) {
  throw new Error("The offers need a product with variants");
}
const [
  {
    availabilityUnknown: _unknown,
    belowPackage: _below,
    priceUnavailableReason: _reason,
    ...variant
  },
] = group.detail.variants;
const unit = { ...variant, priceMinor: 1250, stockCount: 0 };
const unpriced = { ...unit, priceMinor: 0, priceUnavailableReason: "missing-price" };
const withVariants = (...variants: typeof group.detail.variants) => ({
  ...group,
  detail: { ...group.detail, variants },
});

describe("product offers for search engines", () => {
  it("offers the one variant at its own price, to order when it is not in stock", () => {
    expect(productStructuredOffers(withVariants(unit))).toEqual({
      "@type": "Offer",
      availability: "https://schema.org/BackOrder",
      price: "12.50",
      priceCurrency: "CZK",
    });
  });

  it("leaves out variants without a shown price", () => {
    expect(
      productStructuredOffers(
        withVariants(unpriced, unit, { ...unit, priceMinor: 9900, stockCount: 5 }),
      ),
    ).toEqual({
      "@type": "AggregateOffer",
      availability: "https://schema.org/InStock",
      highPrice: "99.00",
      lowPrice: "12.50",
      offerCount: 2,
      priceCurrency: "CZK",
    });
  });

  it("offers nothing without a public price", () => {
    expect(productStructuredOffers(withVariants(unpriced))).toBeUndefined();
    expect(productStructuredOffers(withVariants(unpriced, unpriced))).toBeUndefined();
    expect(
      productStructuredOffers({ ...withVariants(), priceMinor: 0, priceUnavailableReason: "x" }),
    ).toBeUndefined();
  });

  it("claims no availability the page cannot confirm", () => {
    const offer = productStructuredOffers(withVariants({ ...unit, availabilityUnknown: true }));
    expect(offer).toMatchObject({ price: "12.50" });
    expect(offer?.availability).toBeUndefined();
  });
});
