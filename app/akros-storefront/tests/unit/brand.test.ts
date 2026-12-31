import { afterEach, describe, expect, it, rstest } from "@rstest/core";
import { brandLocale, getBrand, toClientBrand } from "@/brand";

afterEach(() => {
  rstest.unstubAllEnvs();
});

describe("storefront brand resolution", () => {
  it("resolves the brand and its newsletter wording on each request", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    const shop = getBrand();
    expect(shop.id).toBe("sroubshop");
    expect(shop.consentWording).toBeTruthy();
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    expect(getBrand().id).toBe("akros");
  });

  it("keeps the AKROS catalogue banners on their product and category pages", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    const { carousel } = getBrand();
    expect(carousel.find((slide) => slide.id === "black-stainless-steel")?.href).toBe(
      "/produkt/nerez-cerny-design-product-37766",
    );
    expect(carousel.find((slide) => slide.id === "solar-panels")?.href).toBe(
      "/kategorie/solar-system",
    );
  });

  it("describes AKROS merchandise rather than the presentation environment", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    const description = getBrand().metadata.description.cs;
    expect(description).toContain("AKROS");
    expect(description).toContain("nerezový");
    expect(description).not.toMatch(/prezentační|OntOS/iu);
  });

  it.each(["AKROS", "shop", "sroub-shop"])(
    "fails loudly on the unknown brand %s",
    (value: string) => {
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

  it.each([undefined, " "])(
    "defaults to the AKROS contact, logo and pickup locations for brand %s",
    (setting) => {
      rstest.stubEnv("STOREFRONT_BRAND", setting);
      const brand = getBrand();
      expect(brand.id).toBe("akros");
      expect(brand.consentWording).toBeUndefined();
      const chrome = toClientBrand(brand, "cs");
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
    },
  );
});
