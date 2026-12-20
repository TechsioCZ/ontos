import { testMoney } from "../support/market-fixture";
import { describe, expect, it } from "@rstest/core";

import { cs } from "@/i18n/cs";
import { describeOfferPrice, PRICE_UNAVAILABLE_LABEL } from "@/lib/format";
import { toRemoteSuggestion } from "@/ontos/search-suggestions";
import type { CatalogProduct } from "@/ontos/catalog-types";

const label = (input: Parameters<typeof describeOfferPrice>[0]) =>
  describeOfferPrice(input, testMoney).label;

describe("describeOfferPrice", () => {
  it("formats a positive CZK price, with „od“ for variant ranges", () => {
    expect(describeOfferPrice({ currency: "CZK", priceMinor: 12_100 }, testMoney)).toEqual({
      available: true,
      label: "121,00 Kč",
    });
    expect(label({ currency: "CZK", priceIsFrom: true, priceMinor: 12_100 })).toBe("od 121,00 Kč");
  });

  it.each([
    ["zero", 0, "Cena v OntOS je nulová, položku proto nelze objednat."],
    ["negative", -100, "Cena v OntOS je nulová, položku proto nelze objednat."],
    ["missing", undefined, "OntOS pro tuto položku nevrátil cenu."],
    ["null", null, "OntOS pro tuto položku nevrátil cenu."],
    ["NaN", Number.NaN, "OntOS pro tuto položku nevrátil cenu."],
    ["fractional", 12.5, "OntOS pro tuto položku nevrátil cenu."],
  ])(
    "never prints 0,00 Kč for a %s price",
    (_name: string, priceMinor: number | null | undefined, reason: string) => {
      const price = describeOfferPrice(
        { currency: "CZK", priceIsFrom: true, priceMinor },
        testMoney,
      );
      expect(price).toEqual({ available: false, label: PRICE_UNAVAILABLE_LABEL, reason });
      expect(price.label).not.toMatch(/Kč|0,00/u);
    },
  );

  it.each([undefined])(
    "refuses an unsupported or missing currency instead of formatting it",
    (currency: undefined) => {
      expect(describeOfferPrice({ currency: "eur", priceMinor: 12_100 }, testMoney)).toEqual({
        available: false,
        label: PRICE_UNAVAILABLE_LABEL,
        reason: "Cena je v nepodporované měně (EUR); e-shop prodává jen v Kč.",
      });
      expect(describeOfferPrice({ currency, priceMinor: 12_100 }, testMoney)).toEqual({
        available: false,
        label: PRICE_UNAVAILABLE_LABEL,
        reason: "OntOS pro tuto položku nevrátil měnu ceny.",
      });
    },
  );

  it("keeps the catalog's own reason when the projection already marked the price unavailable", () => {
    expect(
      describeOfferPrice(
        {
          currency: "CZK",
          priceMinor: 12_100,
          priceUnavailableReason: "OntOS pro tuto položku nevrátil cenu.",
        },
        testMoney,
      ),
    ).toEqual({
      available: false,
      label: PRICE_UNAVAILABLE_LABEL,
      reason: "OntOS pro tuto položku nevrátil cenu.",
    });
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
    priceUnavailableReason: "Cena v OntOS je nulová, položku proto nelze objednat.",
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
      priceUnavailableReason: "Cena v OntOS je nulová, položku proto nelze objednat.",
    });
  });
});
