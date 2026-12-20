import { describe, expect, it } from "@rstest/core";
import { dictionaryFor } from "@/i18n";
import { cs } from "@/i18n/cs";
import { en } from "@/i18n/en";
import { sk } from "@/i18n/sk";
import { currencySymbol, describeOfferPrice, formatPrice } from "@/lib/format";
import { formatCheckoutPrice } from "@/features/checkout/checkout-format";
import { isLocaleSegment, localizeHref, splitLocale, stripLocale } from "@/ontos/market-locale";
import { orderMoney } from "@/ontos/order-model";

// Intl separates amounts with (narrow) no-break spaces.
const plain = (value: string) => value.replaceAll(/[\u00A0\u202F]/gu, " ");

describe("market currency formatting", () => {
  it.each([
    ["CZK", "cs", 123_450, 1234.5],
    ["EUR", "sk", 123_450, 1234.5],
    ["EUR", "en", 123_450, 1234.5],
    ["EUR", "cs", 1230, 12.3],
    ["PLN", "pl", 123_450, 1234.5],
    ["JPY", "en", 123_450, 123_450],
    ["USD", "en", 123_450, 1234.5],
    ["KWD", "en", 123_450, 123.45],
    ["KWD", "en", 123_000, 123],
  ] as const)("uses %s minor units in %s", (currency, locale, minor, major) => {
    const money = { currency, locale };
    const options = { currency, style: "currency" } as const;
    const reference = new Intl.NumberFormat(locale, options);
    expect(formatPrice(minor, money)).toBe(reference.format(major));
    const checkout = Number.isInteger(major)
      ? new Intl.NumberFormat(locale, {
          ...options,
          maximumFractionDigits: 0,
          minimumFractionDigits: 0,
        })
      : reference;
    expect(formatCheckoutPrice(minor, money)).toBe(plain(checkout.format(major)));
    const symbol = new Intl.NumberFormat(locale, { ...options, currencyDisplay: "narrowSymbol" })
      .formatToParts(major)
      .find((part) => part.type === "currency");
    expect(currencySymbol(money)).toBe(symbol?.value);
  });

  it("keeps historical orders without a market separate from malformed snapshots", () => {
    const historical = orderMoney({});
    const market = { currency: "EUR", marketCode: "CZ", marketId: "saved" };
    expect(orderMoney({ market }).currency).toBe(market.currency);
    for (const currency of ["", "ZZZ", "eur"]) {
      expect(() => orderMoney({ market: { ...market, currency } })).toThrow(Error);
    }

    expect(historical.currency).toBe("CZK");
  });

  it("refuses a price in another currency than the market's", () => {
    const eur = { currency: "EUR" as const, locale: "sk" };
    const offered = describeOfferPrice({ currency: "EUR", priceMinor: 1230 }, eur);
    expect(offered.available).toBe(true);
    expect(describeOfferPrice({ currency: "CZK", priceMinor: 12_100 }, eur)).toMatchObject({
      available: false,
    });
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
