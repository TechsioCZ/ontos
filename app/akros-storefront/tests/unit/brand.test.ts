import { afterEach, describe, expect, it, vi } from "vitest";
import { brandLocale, getBrand, toClientBrand } from "@/brand";

afterEach(() => vi.unstubAllEnvs());

describe("storefront brand resolution", () => {
  it("serves AKROS when STOREFRONT_BRAND is unset or empty", () => {
    vi.stubEnv("STOREFRONT_BRAND", "");
    delete process.env.STOREFRONT_BRAND;
    expect(getBrand().id).toBe("akros");
    vi.stubEnv("STOREFRONT_BRAND", " ");
    expect(getBrand().id).toBe("akros");
  });

  it("uses the newsletter consent wording only when the running shop defines one", () => {
    vi.stubEnv("STOREFRONT_BRAND", "sroubshop");
    expect(getBrand().consentWording).toBeTruthy();
    vi.stubEnv("STOREFRONT_BRAND", "");
    delete process.env.STOREFRONT_BRAND;
    expect(getBrand().consentWording).toBeUndefined();
  });

  it("reads the brand at request time", () => {
    vi.stubEnv("STOREFRONT_BRAND", "sroubshop");
    expect(getBrand().id).toBe("sroubshop");
    vi.stubEnv("STOREFRONT_BRAND", "akros");
    expect(getBrand().id).toBe("akros");
  });

  it.each(["AKROS", "shop", "sroub-shop"])(
    "fails loudly on the unknown brand %s",
    (value: string) => {
      vi.stubEnv("STOREFRONT_BRAND", value);
      expect(() => getBrand()).toThrow(/STOREFRONT_BRAND=.* is not a storefront brand/u);
    },
  );

  it("gives client components the chrome in the market's language, English for other markets", () => {
    vi.stubEnv("STOREFRONT_BRAND", "sroubshop");
    const brand = getBrand();
    expect(brandLocale("cs")).toBe("cs");
    expect(brandLocale("sk")).toBe("sk");
    expect(brandLocale("en")).toBe("en");
    expect(brandLocale("pl")).toBe("en");
    const slovak = toClientBrand(brand, "sk");
    const other = toClientBrand(brand, "pl");
    expect(slovak.copyright).not.toBe(other.copyright);
    expect(other.contact.email).toBe(brand.contact.email);
    expect(other.logo).toBeNull();
    expect(other.production).toBeNull();
  });

  it("keeps the AKROS chrome as before", () => {
    vi.stubEnv("STOREFRONT_BRAND", "");
    delete process.env.STOREFRONT_BRAND;
    const chrome = toClientBrand(getBrand(), "cs");
    expect(chrome.contact).toEqual({
      email: "akros@akros.cz",
      phone: { display: "737 591 849", href: "tel:+420737591849" },
    });
    expect(chrome.logo).toEqual({
      footer: "/akros/logo-akros.svg",
      header: "/akros/logo-akros.svg",
    });
    expect(chrome.production).toMatchObject({
      externalUrl: "https://www.akroscz.cz/",
      path: "/kategorie/akroscz-vyroba",
    });
  });

  it("holds no AKROS text, link or asset in the ŠroubShop profile data", () => {
    vi.stubEnv("STOREFRONT_BRAND", "sroubshop");
    const { pages, production, ...data } = getBrand();
    const { about, ...pageData } = pages;
    expect(production).toBeNull();
    expect(JSON.stringify({ data, pageData })).not.toMatch(/akros/iu);
    expect(about).toBeTruthy();
  });
});
