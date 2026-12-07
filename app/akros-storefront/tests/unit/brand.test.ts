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

  it("words the newsletter consent with the running shop's name, leaving AKROS on the OntOS notice", () => {
    vi.stubEnv("STOREFRONT_BRAND", "sroubshop");
    const consent = getBrand().consentWording ?? "";
    expect(consent).toContain("novinek a obchodních nabídek ŠroubShop (Šroubárna Vysočina s.r.o.)");
    expect(consent).not.toMatch(/akros/iu);
    vi.stubEnv("STOREFRONT_BRAND", "");
    delete process.env.STOREFRONT_BRAND;
    expect(getBrand().consentWording).toBeUndefined();
  });

  it("reads the brand at request time", () => {
    vi.stubEnv("STOREFRONT_BRAND", "sroubshop");
    expect(getBrand()).toMatchObject({ id: "sroubshop", logo: null, name: "ŠroubShop" });
    vi.stubEnv("STOREFRONT_BRAND", "akros");
    expect(getBrand()).toMatchObject({ id: "akros", name: "AKROS" });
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
    expect(brandLocale("pl")).toBe("en");
    expect(toClientBrand(brand, "sk").copyright).toBe(
      "© 2026 Šroubárna Vysočina s.r.o. – fiktívna ukážková firma",
    );
    expect(toClientBrand(brand, "pl")).toEqual({
      contact: { email: "eshop@sroubarna.demo" },
      copyright: "© 2026 Šroubárna Vysočina s.r.o. – fictional demo company",
      logo: null,
      name: "ŠroubShop",
      production: null,
    });
  });

  it("keeps the AKROS chrome as before", () => {
    vi.stubEnv("STOREFRONT_BRAND", "");
    delete process.env.STOREFRONT_BRAND;
    expect(toClientBrand(getBrand(), "cs")).toEqual({
      contact: {
        email: "akros@akros.cz",
        phone: { display: "737 591 849", href: "tel:+420737591849" },
      },
      copyright: "Copyright (c) 2014–2026 AKROS b2c",
      logo: { footer: "/akros/footer/logo.png", header: "/akros/logo-akros.png" },
      name: "AKROS",
      production: {
        externalUrl: "https://www.akroscz.cz/",
        headerLabel: "AKROS CZ výroba",
        path: "/kategorie/akroscz-vyroba",
        sidebarLabel: "AKROSCZ Výroba",
      },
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
