import { cs } from "@/i18n/cs";
import { testMoney } from "../support/market-fixture";
import { describe, expect, it } from "@rstest/core";
import { en } from "@/sroubshop/i18n/en";
import { sk } from "@/sroubshop/i18n/sk";
import { describeCatalogPrice } from "@/lib/product-price";

const eur = { currency: "EUR" as const, locale: "sk-SK" };

describe("catalog price label", () => {
  it("marks only a variant group's lower bound as a starting price", () => {
    const group = { currency: "CZK" as const, priceIsFrom: true, priceMinor: 254 };
    const slovak = { ...group, currency: "EUR" as const };
    expect(describeCatalogPrice(group, cs, testMoney)).toEqual({
      kind: "variant",
      label: "od 2,54\u00A0Kč",
    });
    expect(describeCatalogPrice(slovak, sk, eur)).toEqual({
      kind: "variant",
      label: "od 2,54\u00A0€",
    });
    expect(describeCatalogPrice({ ...slovak, priceIsFrom: false }, sk, eur)).toEqual({
      kind: "exact",
      label: "2,54\u00A0€",
    });
  });

  it.each([true, false])("explains unavailable prices (from: %s)", (priceIsFrom) => {
    const dictionary = priceIsFrom ? cs : en;
    const zero = { currency: "CZK" as const, priceIsFrom, priceMinor: 0 };
    expect(describeCatalogPrice(zero, dictionary, testMoney)).toEqual({
      kind: "unavailable",
      label: dictionary.product.priceUnavailable,
      reason: dictionary.product.priceReason.zeroPrice,
    });
    expect(describeCatalogPrice({ ...zero, priceMinor: 500 }, sk, eur)).toEqual({
      kind: "unavailable",
      label: sk.product.priceUnavailable,
      reason: sk.product.priceReason.unsupportedCurrency("CZK", "€"),
    });
  });
});
