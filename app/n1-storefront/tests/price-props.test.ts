import { describe, expect, it } from "effect-rstest";
import type { ProductCardModel } from "../src/ontos/catalog-model";
import { formatMarketAmount, priceProps } from "../src/features/price-props";

const product: ProductCardModel = {
  currency: "CZK",
  description: "",
  id: "owner-product",
  image: null,
  name: "Owner product",
  priceFrom: false,
  priceMinor: 119_900,
  sku: "",
  slug: "owner-product",
  stock: "unknown",
};

const copy = {
  from: "od",
  priceExcludingVat: "{amount} bez DPH",
  priceUnavailable: "Cena není dostupná",
};

describe("owner price labels", () => {
  it("renders an explicit owner net amount in the existing price metadata slot", () => {
    expect(priceProps(product, copy, "cs", 99_091)).toEqual({
      amountLabel: "1\u00A0199\u00A0Kč",
      state: "known",
      taxLabel: "990,91\u00A0Kč bez DPH",
    });
  });
  it("does not attach a leaf net amount to an unavailable or group-from price", () => {
    expect(priceProps({ ...product, priceMinor: null }, copy, "cs", 99_091)).not.toHaveProperty(
      "taxLabel",
    );
    expect(priceProps({ ...product, priceFrom: true }, copy, "cs", 99_091)).not.toHaveProperty(
      "taxLabel",
    );
  });
  it("omits unnecessary decimal zeros for whole-crown prices", () => {
    expect(priceProps(product, copy, "cs")).toEqual({
      amountLabel: "1\u00A0199\u00A0Kč",
      state: "known",
    });
  });
  it("preserves a real fractional crown amount", () => {
    expect(priceProps({ ...product, priceMinor: 119_950 }, copy, "cs")).toEqual({
      amountLabel: "1\u00A0199,5\u00A0Kč",
      state: "known",
    });
  });
  it("does not turn a missing owner price into a zero or an amount label", () => {
    expect(priceProps({ ...product, priceMinor: null }, copy, "cs")).toEqual({
      label: copy.priceUnavailable,
      state: "on-request",
    });
  });
  it("preserves the owner minimum and currency without inventing a prefix from variant count", () => {
    const result = priceProps({ ...product, currency: "EUR", priceFrom: true }, copy, "en");
    expect(result).toEqual({ amountLabel: "€1,199.00", state: "known" });
  });
  it("does not present multiple same-priced sizes as a price range", () => {
    const grouped = { ...product, priceFrom: true, variantCount: 8 };
    expect(priceProps(grouped, copy, "cs")).toEqual({
      amountLabel: "1\u00A0199\u00A0Kč",
      state: "known",
    });
  });
});

it("formats market minor units without rounding away significant digits", () => {
  expect(formatMarketAmount(1234, "en", "JPY")).toContain("1,234");
  expect(formatMarketAmount(1234, "en", "KWD")).toContain("1.234");
  expect(formatMarketAmount(Number.MAX_SAFE_INTEGER, "en", "USD")).toContain(
    "90,071,992,547,409.91",
  );
});
