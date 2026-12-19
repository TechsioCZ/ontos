// @vitest-environment node
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  isMarketRedirectPath,
  isPaymentPagePath,
  localizeHref,
  sameRouteIn,
  stripLocale,
} from "@/ontos/market-locale";
import { internalPath, localizePath, ROUTE_PATHS } from "@/ontos/route-paths";

const appRoot = fileURLToPath(new URL("../../src/app", import.meta.url));

/** Every page of the route tree as its first static path (`/kosik/shrnuti`, `/produkt`), dynamic segments cut. */
const pagePaths = (directory: string): string[] =>
  readdirSync(directory).flatMap((name) => {
    const entry = path.join(directory, name);
    if (statSync(entry).isDirectory()) {
      return pagePaths(entry);
    }
    if (name !== "page.tsx") {
      return [];
    }
    // A route group (`(home)`) organizes files without adding a path segment.
    const segments = path
      .relative(appRoot, directory)
      .split("/")
      .filter((segment) => segment !== "" && !(segment.startsWith("(") && segment.endsWith(")")));
    const firstDynamic = segments.findIndex((segment) => segment.startsWith("["));
    const fixed = firstDynamic === -1 ? segments : segments.slice(0, firstDynamic);
    return [`/${fixed.join("/")}`];
  });

describe("storefront page paths per language", () => {
  const table = Object.entries(ROUTE_PATHS);

  it("gives every page of the route tree its words in every language", () => {
    const pages = [...new Set(pagePaths(appRoot))].filter((page) => page !== "/");
    for (const page of pages) {
      // A page is covered by its own entry or, below a dynamic or nested route, by its parent's.
      expect(table.some(([czech]) => page === czech || page.startsWith(`${czech}/`))).toBe(true);
      for (const locale of ["en", "sk"]) {
        expect(internalPath(localizePath(page, locale), locale)).toBe(page);
      }
    }
  });

  it("never gives two pages the same words in one language", () => {
    for (const locale of ["en", "sk"] as const) {
      const words = table.map(([, localized]) => localized[locale]);
      expect(new Set(words).size).toBe(words.length);
      // A word another page has in Czech would make an old Czech link ambiguous.
      for (const [czech, localized] of table) {
        const holder = table.find(([other]) => other === localized[locale]);
        expect(holder === undefined || holder[0] === czech).toBe(true);
      }
    }
  });

  it("nests each nested page under its parent's words", () => {
    const nested = table.flatMap(([czech, localized]) =>
      table
        .filter(([other]) => czech.startsWith(`${other}/`))
        .map(([, parent]) => [
          localized.en.startsWith(`${parent.en}/`),
          localized.sk.startsWith(`${parent.sk}/`),
        ]),
    );
    expect(nested.length).toBeGreaterThan(0);
    expect(nested.flat().every(Boolean)).toBe(true);
  });

  it("builds links in the market's own words and keeps slug, query and hash", () => {
    expect(localizeHref("/kosik/doprava-platba", "en")).toBe("/en/cart/shipping-payment");
    expect(localizeHref("/kosik/dodaci-udaje", "sk")).toBe("/sk/kosik/dodacie-udaje");
    expect(localizeHref("/produkt/vrut-din-7997?variant=a#detail", "en")).toBe(
      "/en/product/vrut-din-7997?variant=a#detail",
    );
    expect(localizeHref("/kategorie/srouby", "sk")).toBe("/sk/kategoria/srouby");
    expect(localizeHref("/kosik", "cs")).toBe("/cs/kosik");
    expect(localizeHref("/kosikx", "en")).toBe("/en/kosikx");
    expect(localizeHref("/", "en")).toBe("/en");
    expect(localizeHref("/en/cart", "en")).toBe("/en/cart");
    expect(localizeHref("https://example.test/kosik", "en")).toBe("https://example.test/kosik");
    // A market language without its own words keeps the Czech ones.
    expect(localizeHref("/kosik", "pl")).toBe("/pl/kosik");
  });

  it("reads a public path back as its page, in its own words or the Czech ones", () => {
    expect(stripLocale("/en/cart/summary")).toBe("/kosik/shrnuti");
    expect(stripLocale("/sk/moj-ucet/reklamacie")).toBe("/muj-ucet/reklamace");
    expect(stripLocale("/en/kosik/shrnuti")).toBe("/kosik/shrnuti");
    expect(stripLocale("/en/product/cart")).toBe("/produkt/cart");
    expect(stripLocale("/cs/kosik")).toBe("/kosik");
  });

  it("sends the switcher to the same page in the other language", () => {
    expect(sameRouteIn(stripLocale("/sk/kosik/zhrnutie"), "", "en")).toBe("/en/cart/summary");
    expect(sameRouteIn(stripLocale("/en/cart/summary"), "", "sk")).toBe("/sk/kosik/zhrnutie");
    expect(sameRouteIn(stripLocale("/en/product/matice"), "", "cs")).toBe("/cs/produkt/matice");
    expect(sameRouteIn(stripLocale("/en"), "", "cs")).toBe("/cs");
  });

  it("keeps the query of the page when switching the language", () => {
    expect(sameRouteIn(stripLocale("/sk/vyhladavanie"), "q=DIN+934", "en")).toBe(
      "/en/search?q=DIN+934",
    );
    expect(sameRouteIn(stripLocale("/en/search"), "q=DIN 934&page=3", "cs")).toBe(
      "/cs/vyhledavani?q=DIN+934&page=3",
    );
    expect(
      sameRouteIn(stripLocale("/cs/kategorie/matice"), "q=pozink&sort=price-desc&page=2", "sk"),
    ).toBe("/sk/kategoria/matice?q=pozink&sort=price-desc&page=2");
    expect(sameRouteIn(stripLocale("/sk/historia-objednavok"), "offset=20", "en")).toBe(
      "/en/order-history?offset=20",
    );
    expect(sameRouteIn(stripLocale("/en/product/matice"), "variant=m8", "sk")).toBe(
      "/sk/produkt/matice?variant=m8",
    );
    expect(sameRouteIn(stripLocale("/sk"), "q=šroub", "cs")).toBe("/cs?q=%C5%A1roub");
  });

  it("accepts only a market's own payment page as the payment redirect", () => {
    expect(isPaymentPagePath("/en/payment/mock?token=abc.def")).toBe(true);
    expect(isPaymentPagePath("/sk/platba/mock?token=abc")).toBe(true);
    expect(isPaymentPagePath("/cs/platba/mock?token=abc")).toBe(true);
    expect(isPaymentPagePath("/en/platba/mock?token=abc")).toBe(false);
    expect(isPaymentPagePath("/en/cart")).toBe(false);
    expect(isPaymentPagePath("//evil.test/en/payment/mock")).toBe(false);
    expect(isPaymentPagePath(String.raw`/\evil.test/payment/mock`)).toBe(false);
    expect(isPaymentPagePath("https://evil.test/en/payment/mock")).toBe(false);
    expect(isPaymentPagePath("/payment/mock?token=abc")).toBe(false);
  });

  it("redirects a page only to a same-origin path of its own market", () => {
    for (const href of [
      "/en",
      "/en/product/vrut?variant=m6",
      "/en/cart/summary#x",
      "/cs/kategorie/srouby?x=%2F%2F",
    ]) {
      expect(isMarketRedirectPath(href, href.slice(1, 3))).toBe(true);
    }
    for (const href of [
      "//evil.com",
      "/en//evil.com",
      String.raw`/en/\evil.com`,
      String.raw`/\evil.com`,
      "/en/%2F%2Fevil.com",
      "/en/%2f%2fevil.com",
      "/en/%5Cevil.com",
      "/en/%5cevil.com",
      "/en/%E0%A4%A",
      "https://evil.com/en",
      "/sk/product/vrut",
      "/english",
      "/en/../evil",
      "/en/a\nb",
    ]) {
      expect(isMarketRedirectPath(href, "en")).toBe(false);
    }
  });
});
