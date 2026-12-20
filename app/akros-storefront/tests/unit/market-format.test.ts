import { describe, expect, it } from "@rstest/core";
import { dictionaryFor } from "@/i18n";
import { cs } from "@/i18n/cs";
import { en } from "@/i18n/en";
import { sk } from "@/i18n/sk";
import { currencySymbol, describeOfferPrice, formatPrice } from "@/lib/format";
import { formatCheckoutPrice } from "@/features/checkout/checkout-format";
import { isLocaleSegment, localizeHref, splitLocale, stripLocale } from "@/ontos/market-locale";
import { orderMoney } from "@/ontos/order-model";
import { marketLabel } from "@/ontos/market-label";

// Intl separates amounts with (narrow) no-break spaces.
const plain = (value: string) => value.replaceAll(/[\u00A0\u202F]/gu, " ");

describe("market currency formatting", () => {
  it.each([
    [{ currency: "CZK" as const, locale: "cs" }, "1 234,50 Kč", "Kč"],
    [{ currency: "EUR" as const, locale: "sk" }, "1 234,50 €", "€"],
    [{ currency: "EUR" as const, locale: "en" }, "€1,234.50", "€"],
    [{ currency: "PLN" as const, locale: "pl" }, "1234,50 zł", "zł"],
  ])("formats %o", (money, price, symbol) => {
    expect(plain(formatPrice(123_450, money))).toBe(price);
    expect(currencySymbol(money)).toBe(symbol);
  });

  it.each([
    ["JPY", "¥123,450"],
    ["USD", "$1,234.50"],
    ["KWD", "KWD 123.450"],
  ])("displays %s in its own minor units", (currency, expected) => {
    expect(plain(formatPrice(123_450, { currency, locale: "en" }))).toBe(expected);
  });

  it.each([
    ["JPY", 123_450, "¥123,450"],
    ["USD", 123_450, "$1,234.50"],
    ["KWD", 123_450, "KWD 123.450"],
    ["KWD", 123_000, "KWD 123"],
  ] as const)("shows %s checkout minor units %i", (currency, minor, expected) => {
    expect(formatCheckoutPrice(minor, { currency, locale: "en" })).toBe(expected);
  });

  it("keeps historical orders without a market separate from malformed snapshots", () => {
    const historical = orderMoney({});
    const market = { currency: "EUR", marketCode: "CZ", marketId: "saved" };
    expect(plain(formatPrice(12_100, orderMoney({ market })))).toBe("121,00 €");
    for (const currency of ["", "ZZZ", "eur"]) {
      expect(() => orderMoney({ market: { ...market, currency } })).toThrow(
        "Invalid market currency",
      );
    }

    expect(plain(formatPrice(12_100, historical))).toBe("121,00 Kč");
    expect(plain(formatCheckoutPrice(12_100, historical))).toBe("121 Kč");
    expect(plain(formatCheckoutPrice(1230, { currency: "EUR", locale: "sk" }))).toBe("12,30 €");
  });

  it("uses the configured currency independently of Czech presentation", () => {
    const money = { currency: "EUR" as const, locale: "cs" };
    expect(formatCheckoutPrice(1230, money)).toBe("12,30 €");
    expect(plain(formatPrice(1230, money))).toBe("12,30 €");
  });
  it("refuses a price in another currency than the market's", () => {
    const eur = { currency: "EUR" as const, locale: "sk" };
    const offered = describeOfferPrice({ currency: "EUR", priceMinor: 1230 }, eur);
    expect(offered.available && plain(offered.label)).toBe("12,30 €");
    expect(describeOfferPrice({ currency: "CZK", priceMinor: 12_100 }, eur)).toEqual({
      available: false,
      label: "Cena není dostupná",
      reason: "Cena je v nepodporované měně (CZK); e-shop prodává jen v €.",
    });
  });

  it("labels switcher entries with the market's country or locale and currency", () => {
    expect(marketLabel({ currency: "CZK", label: "CZ", locale: "cs" })).toBe("CZ · Kč");
    expect(marketLabel({ currency: "EUR", label: "SK", locale: "sk" })).toBe("SK · €");
    expect(marketLabel({ currency: "EUR", label: "EN", locale: "en" })).toBe("EN · €");
    expect(marketLabel({ label: "DE", locale: "de" })).toBe("DE");
  });
});

describe("market paths", () => {
  it.each([
    ["/sk/kategorie/srouby", "sk", "/kategorie/srouby"],
    ["/cs", "cs", "/"],
    ["/cs/", "cs", "/"],
    ["/de/produkt/x", "de", "/produkt/x"],
    ["/faq", undefined, "/faq"],
    ["/kategorie/x", undefined, "/kategorie/x"],
    ["/CS/x", undefined, "/CS/x"],
    ["/", undefined, "/"],
  ])("splits %s", (path, locale, rest) => {
    expect(splitLocale(path)).toEqual(locale === undefined ? { rest } : { locale, rest });
    expect(stripLocale(path)).toBe(rest);
  });

  it("accepts only 2–3 lowercase letters that are not an existing route", () => {
    expect(["cs", "sk", "en", "de", "fil"].every(isLocaleSegment)).toBe(true);
    expect(["faq", "api", "kosik", "c", "en-gb", "EN", ""].some(isLocaleSegment)).toBe(false);
  });

  it.each([
    ["/", "/sk"],
    ["/?q=x", "/sk?q=x"],
    ["/kosik", "/sk/kosik"],
    ["/produkt/vrut?variant=3", "/sk/produkt/vrut?variant=3"],
    ["/sk/kosik", "/sk/kosik"],
    ["/sk", "/sk"],
    ["/skladem", "/sk/skladem"],
    ["https://www.akroscz.cz/", "https://www.akroscz.cz/"],
    ["//cdn.test/x", "//cdn.test/x"],
    ["#primy-kontakt", "#primy-kontakt"],
    ["mailto:akros@akros.cz", "mailto:akros@akros.cz"],
  ])("prefixes %s for the Slovak market", (href, localized) => {
    expect(localizeHref(href, "sk")).toBe(localized);
  });

  it("leaves hrefs unprefixed outside a market", () => {
    const { locale, rest } = splitLocale("/kosik");
    expect(localizeHref(rest, locale)).toBe("/kosik");
  });
});

describe("chrome dictionaries", () => {
  it("selects the market language and falls back to English", () => {
    expect(dictionaryFor("cs")).toBe(cs);
    expect(dictionaryFor("sk")).toBe(sk);
    expect(dictionaryFor("en")).toBe(en);
    expect(dictionaryFor("de")).toBe(en);
    expect(dictionaryFor("constructor")).toBe(en);
  });
});
