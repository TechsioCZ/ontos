import { describe, expect, it } from "@rstest/core";
import { dictionaryFor } from "@/i18n";
import { cs } from "@/i18n/cs";
import { en } from "@/sroubshop/i18n/en";
import { sk } from "@/sroubshop/i18n/sk";
import { currencySymbol, formatPrice } from "@/lib/format";
import { formatCheckoutPrice } from "@/features/checkout/checkout-format";
import { localizeHref } from "@/ontos/market-href";
import { isLocaleSegment, splitLocale, stripLocale } from "@/ontos/market-locale";
import { orderMoney } from "@/ontos/order-model";

describe("market currency formatting", () => {
  it.each([
    ["CZK", "cs", 123_450, "1\u00A0234,50\u00A0Kč", "1 234,50 Kč", "Kč"],
    ["EUR", "sk", 1_234_550, "12\u00A0345,50\u00A0€", "12 345,50 €", "€"],
    ["EUR", "en", 123_450, "€1,234.50", "€1,234.50", "€"],
    ["EUR", "cs", 1230, "12,30\u00A0€", "12,30 €", "€"],
    ["PLN", "pl", 1_234_550, "12\u00A0345,50\u00A0zł", "12 345,50 zł", "zł"],
    ["JPY", "en", 123_450, "¥123,450", "¥123,450", "¥"],
    ["USD", "en", 123_450, "$1,234.50", "$1,234.50", "$"],
    ["KWD", "en", 123_450, "KWD\u00A0123.450", "KWD 123.450", "KWD"],
    ["KWD", "en", 123_000, "KWD\u00A0123.000", "KWD 123", "KWD"],
  ] as const)(
    "shows %s minor units in %s (%i)",
    (currency, locale, minor, price, checkout, symbol) => {
      const money = { currency, locale };
      expect(formatPrice(minor, money)).toBe(price);
      expect(formatCheckoutPrice(minor, money)).toBe(checkout);
      expect(currencySymbol(money)).toBe(symbol);
    },
  );

  it("keeps historical orders without a market separate from malformed snapshots", () => {
    const historical = orderMoney({});
    const market = { currency: "EUR", marketCode: "CZ", marketId: "saved" };
    expect(orderMoney({ market }).currency).toBe(market.currency);
    for (const currency of ["", "ZZZ", "eur"]) {
      expect(() => orderMoney({ market: { ...market, currency } })).toThrow(Error);
    }

    expect(historical.currency).toBe("CZK");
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
    ["/?q=x", "/sk?q=x"],
    ["/kosik", "/sk/kosik"],
    ["/produkt/vrut?variant=3", "/sk/produkt/vrut?variant=3"],
    ["/sk", "/sk"],
    ["/skladem", "/sk/skladem"],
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
