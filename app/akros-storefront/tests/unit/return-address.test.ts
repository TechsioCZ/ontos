import { expect, it } from "@rstest/core";
import { storePath } from "@/ontos/market-href";
import { returnAddress, returnFrom, withReturn } from "@/ontos/return-address";

it.each([
  ["/", "/"],
  ["/cs", "/"],
  ["/kosik", "/kosik"],
  [
    "/cs/produkt/vrut?variant=3%2C5&x=a%20b#product-variants",
    "/produkt/vrut?variant=3%2C5&x=a%20b#product-variants",
  ],
  ["/vyhledavani?q=https://x.test//y", "/vyhledavani?q=https://x.test//y"],
  ["/historie-objednavek?page=2&_rsc=1a", "/historie-objednavek?page=2"],
  ["/prihlasenix", "/prihlasenix"],
])("returns to %s", (value, address) => {
  expect(returnAddress(value)).toBe(address);
});

it.each([
  undefined,
  null,
  "",
  ["/kosik", "/"],
  "kosik",
  "?x=1",
  "#x",
  " /kosik",
  "https://evil.test/x",
  "mailto:a@evil.test",
  "//evil.test",
  "///evil.test",
  String.raw`/\evil.test`,
  String.raw`\\evil.test`,
  String.raw`/kosik\x`,
  "/\t/evil.test",
  "/kosik\r\nset-cookie: a=b",
  "/kosik\u0000",
  "/kosik\u0085",
  "/x/..//evil.test",
  "/cs//evil.test",
  "/%2Fevil.test",
  "/cs/%2F%2Fevil.test",
  "/%5Cevil.test",
  "/%0D%0Ax",
  "/%E0%A4%A",
  "/prihlaseni",
  "/cs/prihlaseni?returnTo=%2Fkosik",
  "/kosik/../prihlaseni",
  "/%70rihlaseni",
  "/registrace",
  "/dokonceni-registrace",
  "/overeni-emailu?stav=overeno",
  "/odhlaseni",
  "/zapomenute-heslo",
  "/obnova-hesla?token=x",
])("never returns to %j", (value) => {
  expect(returnAddress(value)).toBeUndefined();
});

it("knows the page words of every ŠroubShop market", () => {
  expect(returnAddress("/en/login", storePath)).toBeUndefined();
  expect(returnAddress("/en/cart/summary?x=1", storePath)).toBe("/kosik/shrnuti?x=1");
});

it("works in a browser without URL.parse", () => {
  const native = Object.getOwnPropertyDescriptor(URL, "parse");
  Reflect.deleteProperty(URL, "parse");
  try {
    expect(returnFrom("/produkt/vrut", "?a=1", "#z")).toBe("/produkt/vrut?a=1#z");
  } finally {
    if (native !== undefined) {
      Object.defineProperty(URL, "parse", native);
    }
  }
});

it("keeps the address through the sign-in pages' own links", () => {
  const href = withReturn("/registrace", "/produkt/vrut?a=1&b=2#z");
  expect(href).toBe("/registrace?returnTo=%2Fprodukt%2Fvrut%3Fa%3D1%26b%3D2%23z");
  expect(returnFrom("/registrace", href.slice("/registrace".length))).toBe(
    "/produkt/vrut?a=1&b=2#z",
  );
  expect(returnFrom("/prihlaseni", "?returnTo=%2Fkosik", "#x")).toBe("/kosik");
  expect(returnFrom("/prihlaseni", "")).toBeUndefined();
  expect(withReturn("/prihlaseni")).toBe("/prihlaseni");
});
