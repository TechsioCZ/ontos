import { testMoney } from "../support/market-fixture";
import { describe, expect, it } from "@rstest/core";

import { cs } from "@/i18n/cs";
import { describeOfferPrice } from "@/lib/format";
import { toRemoteSuggestion } from "@/ontos/search-suggestions";
import type { CatalogProduct } from "@/ontos/catalog-types";

describe("describeOfferPrice", () => {
  it.each([0, -100, undefined, null, Number.NaN, 12.5])(
    "refuses invalid price %j",
    (priceMinor) => {
      expect(
        describeOfferPrice({ currency: "CZK", priceIsFrom: true, priceMinor }, testMoney).available,
      ).toBe(false);
    },
  );
  it.each(["eur", undefined])("refuses currency %j", (currency) => {
    expect(describeOfferPrice({ currency, priceMinor: 12_100 }, testMoney).available).toBe(false);
  });
  it("honors a projection refusal even with a positive price", () => {
    const offer = { currency: "CZK", priceMinor: 12_100 };
    expect(describeOfferPrice(offer, testMoney).available).toBe(true);
    expect(
      describeOfferPrice({ ...offer, priceUnavailableReason: "blocked" }, testMoney).available,
    ).toBe(false);
  });
});

describe("toRemoteSuggestion", () => {
  const product: CatalogProduct = {
    alternateSlugs: { cs: "sroub" },
    categoryId: "fasteners",
    currency: "CZK",
    description: "",
    detail: { descriptionParagraphs: [], parameters: [], priceTiers: [], variants: [] },
    featuredPosition: null,
    id: "p1",
    imageAlt: "Šroub",
    imageSrc: "/a.jpg",
    isAction: false,
    isNew: false,
    isRecommended: false,
    isSale: false,
    minimumQuantity: 1,
    name: "Šroub",
    priceMinor: 0,
    priceUnavailableReason: "zero-price",
    sku: "S1",
    slug: "sroub",
    stockCount: 0,
    unit: "ks",
    variantSummary: { count: 0, minGrossPriceMinor: null, stockOnHand: 0, units: [] },
  };

  it("carries the price-unavailable reason to the header search", () => {
    expect(toRemoteSuggestion(product, "", cs)).toMatchObject({
      hasVariants: false,
      priceMinor: 0,
      priceUnavailableReason: product.priceUnavailableReason,
    });
  });
});
