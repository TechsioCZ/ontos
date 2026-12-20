import { cs } from "@/i18n/cs";
import { testMoney } from "../support/market-fixture";
import { describe, expect, it } from "@rstest/core";
import { en } from "@/i18n/en";
import { sk } from "@/i18n/sk";
import { describeCatalogPrice } from "@/lib/product-price";

const eur = { currency: "EUR" as const, locale: "sk-SK" };

describe("catalog price label", () => {
  it("shows the owner-provided lower bound for a variant group", () => {
    expect(
      describeCatalogPrice({ currency: "CZK", priceIsFrom: true, priceMinor: 254 }, cs, testMoney)
        .kind,
    ).toBe("variant");
    expect(
      describeCatalogPrice({ currency: "EUR", priceIsFrom: true, priceMinor: 254 }, sk, eur).kind,
    ).toBe("variant");
  });
  it("does not invent a lower bound when the group price is unavailable", () => {
    expect(
      describeCatalogPrice({ currency: "CZK", priceIsFrom: true, priceMinor: 0 }, cs, testMoney)
        .kind,
    ).toBe("unavailable");
    expect(
      describeCatalogPrice({ currency: "CZK", priceIsFrom: true, priceMinor: 254 }, sk, eur).kind,
    ).toBe("unavailable");
  });
  it("formats an exact price in the market currency", () => {
    expect(
      describeCatalogPrice({ currency: "EUR", priceIsFrom: false, priceMinor: 254 }, sk, eur).kind,
    ).toBe("exact");
  });
  it("never formats a missing, zero or foreign-currency price", () => {
    expect(
      describeCatalogPrice({ currency: "CZK", priceIsFrom: false, priceMinor: 0 }, en, testMoney),
    ).toMatchObject({ kind: "unavailable" });
    expect(
      describeCatalogPrice({ currency: "CZK", priceIsFrom: false, priceMinor: 500 }, sk, eur).kind,
    ).toBe("unavailable");
  });
});
