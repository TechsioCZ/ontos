import { afterEach, describe, expect, it, rstest } from "@rstest/core";
import { brandLocale, getBrand, toClientBrand } from "@/brand";

afterEach(() => {
  rstest.unstubAllEnvs();
});

describe("storefront brand resolution", () => {
  it("serves AKROS when STOREFRONT_BRAND is unset or empty", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "");
    delete process.env.STOREFRONT_BRAND;
    expect(getBrand().id).toBe("akros");
    rstest.stubEnv("STOREFRONT_BRAND", " ");
    expect(getBrand().id).toBe("akros");
  });

  it("uses the newsletter consent wording only when the running shop defines one", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    expect(getBrand().consentWording).toBeTruthy();
    rstest.stubEnv("STOREFRONT_BRAND", "");
    delete process.env.STOREFRONT_BRAND;
    expect(getBrand().consentWording).toBeUndefined();
  });

  it("reads the brand at request time", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    expect(getBrand().id).toBe("sroubshop");
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    expect(getBrand().id).toBe("akros");
  });

  it.each(["AKROS", "shop", "sroub-shop"])(
    "fails loudly on the unknown brand %s",
    (value: string) => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
      expect(getBrand().id).toBe("akros");
      rstest.stubEnv("STOREFRONT_BRAND", value);
      expect(() => getBrand()).toThrow(Error);
    },
  );

  it("gives client components the chrome in the market's language, English for other markets", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    const brand = getBrand();
    expect(brandLocale("cs")).toBe("cs");
    expect(brandLocale("sk")).toBe("sk");
    expect(brandLocale("en")).toBe("en");
    expect(brandLocale("pl")).toBe("en");

    const other = toClientBrand(brand, "pl");

    expect(other.contact.email).toBe(brand.contact.email);
    expect(other.logo).toBeNull();
    expect(other.production).toBeNull();
  });

  it("keeps the AKROS chrome as before", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "");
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
    expect(chrome.pickupLocations).toHaveLength(3);
    expect(chrome.pickupLocations[0]).toMatchObject({
      city: "Praha 8 – Ďáblice",
      postalCode: "182 00",
      street: "Chřibská 207/41",
    });
  });
});
