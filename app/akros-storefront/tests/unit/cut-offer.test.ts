import { expect, it } from "@rstest/core";
import { toCutOffer } from "@/features/cart/cut-offer";

it("explains unverified bar stock in the cutting dialog before the item is in the cart", () => {
  const unavailable = "Could not verify price and availability.";
  const unverifiedBars = "Could not verify availability of full-length bars for this cut.";
  const request = {
    cartItem: {
      imageAlt: "",
      imageSrc: "",
      minimumQuantity: 1,
      name: "Square tube",
      priceMinor: 1000,
      productId: "product",
      sku: "tube",
      slug: "square-tube",
      stockCount: 9,
      unit: "m",
    },
    cutKey: "tube:1000:1",
    cutLength: 1000,
    cutPieces: 1,
    insufficientBars: "Not enough full-length bars in stock.",
    unavailable,
    unverifiedBars,
    variant: {
      id: "variant",
      label: "10 × 10 mm",
      minimumQuantity: 1,
      parameters: [],
      priceMinor: 1000,
      priceTiers: [],
      sku: "tube",
      stockCount: 9,
      unit: "m",
    },
  };

  const cut = { cutLengthMm: request.cutLength, pieceCount: request.cutPieces };
  const body = {
    canCheckout: false,
    issues: ["Remove this item from the cart."],
    lineIssues: [{ code: "AVAILABILITY_UNKNOWN" }],
  };
  const line = { ...request.cartItem, cut, quantity: 1 };
  const offer = toCutOffer(body, line, cut, request, Response.json(body));
  expect(offer).toEqual({ key: request.cutKey, message: unverifiedBars, retryable: true });
});
