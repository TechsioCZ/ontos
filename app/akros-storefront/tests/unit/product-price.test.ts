import { cs } from "@/i18n/cs";
import { testMoney } from "../support/market-fixture";
import { describe, expect, it } from "vitest";
import { en } from "@/i18n/en";
import { sk } from "@/i18n/sk";
import { describeCatalogPrice, getCatalogPriceLabel } from "@/lib/product-price";

const eur = { currency: "EUR" as const, locale: "sk-SK" };

describe("catalog price label", () => {
  it("shows the variant-price prompt instead of a group lower bound", () => {
    expect(
      getCatalogPriceLabel({ currency: "CZK", priceIsFrom: true, priceMinor: 254 }, cs, testMoney),
    ).toBe("Cena dle varianty");
    expect(
      getCatalogPriceLabel({ currency: "EUR", priceIsFrom: true, priceMinor: 254 }, sk, eur),
    ).toBe("Cena podľa variantu");
  });
  it("formats an exact price in the market currency", () => {
    expect(
      getCatalogPriceLabel({ currency: "EUR", priceIsFrom: false, priceMinor: 254 }, sk, eur),
    ).toMatch(/^2,54\s€$/u);
  });
  it("never formats a missing, zero or foreign-currency price", () => {
    expect(
      describeCatalogPrice({ currency: "CZK", priceIsFrom: false, priceMinor: 0 }, en, testMoney),
    ).toEqual({
      kind: "unavailable",
      label: "Price unavailable",
      reason: "The price in OntOS is zero, so this item cannot be ordered.",
    });
    expect(
      describeCatalogPrice({ currency: "CZK", priceIsFrom: false, priceMinor: 500 }, sk, eur).kind,
    ).toBe("unavailable");
  });
});
