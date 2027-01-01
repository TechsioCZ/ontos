import { describe, expect, it } from "@rstest/core";
import {
  automaticProductSeo,
  effectiveSeo,
  getProductDescriptionParagraphs,
} from "@app/merchandise-storefront-contracts/storefront-seo";

const pricingNotice =
  "Limity množstevních slev: nižší cena od 100 kusů další snížení ceny od 500 kusů Snížená cena se projeví po vložení zboží do košíku";

describe("getProductDescriptionParagraphs", () => {
  it("omits only the known standalone quantity-pricing notice", () => {
    expect(getProductDescriptionParagraphs([pricingNotice, `${pricingNotice}.`])).toEqual([]);
  });

  it("preserves material and safety information following the pricing notice", () => {
    const material =
      "Tuto položku zadávejte v případě, že trváte na přesném dodání materiálu A4 - 70.";
    const resistance = "Odolnost: dlouhodobě- 90-100 stupňůkrátkodobě- 140 stupňů";
    expect(
      getProductDescriptionParagraphs([
        `${pricingNotice} ${material}`,
        `${pricingNotice}. ${resistance}`,
      ]),
    ).toEqual([material, resistance]);
  });

  it("keeps other mentions of discounts and preserves paragraph order", () => {
    const paragraphs = [
      "Snížená cena výrobku nemění požadovanou pevnost materiálu.",
      "Přehled množstevních slev je součástí technických podmínek.",
      "Kompletní sortiment pro fotovoltaické panely",
    ];
    expect(getProductDescriptionParagraphs(paragraphs)).toEqual(paragraphs);
  });

  it("handles missing and whitespace-only descriptions", () => {
    expect(getProductDescriptionParagraphs([])).toEqual([]);
    expect(getProductDescriptionParagraphs(["", "  ", "  Technický popis  "])).toEqual([
      "Technický popis",
    ]);
  });
});

describe("product SEO", () => {
  const rivets = {
    name: "NÝTY TRHACÍ ISO 15983/A2",
    paragraphs: [],
    shortDescription: "",
    sku: "10733700",
    variants: [
      { id: "a", label: "nýt 3 x 6 /A2", parameters: [] },
      { id: "b", label: "nýt 6,4 x 40 /A2", parameters: [] },
    ],
  };
  const automatic = automaticProductSeo(rivets, true);

  it("generates the description from the copy, the variants or the code", () => {
    expect(automatic).toEqual({
      description: "NÝTY TRHACÍ ISO 15983/A2. Průměr: 3–6,4 mm. Délka: 6–40 mm.",
      title: "NÝTY TRHACÍ ISO 15983/A2",
    });
    expect(
      automaticProductSeo({ ...rivets, paragraphs: ["Technický popis"] }, true).description,
    ).toBe("NÝTY TRHACÍ ISO 15983/A2. Technický popis");
    expect(automaticProductSeo({ ...rivets, variants: [] }, true).description).toBe(
      "NÝTY TRHACÍ ISO 15983/A2. Kód produktu: 10733700",
    );
    expect(automaticProductSeo({ ...rivets, shortDescription: "Krátký" }, false).description).toBe(
      "Krátký",
    );
  });

  it("lets each manual value win until it is cleared", () => {
    expect(effectiveSeo({ seoDescription: "", seoTitle: "Vlastní" }, automatic)).toEqual({
      ...automatic,
      title: "Vlastní",
    });
    expect(effectiveSeo({ seoDescription: " ", seoTitle: "" }, automatic)).toEqual(automatic);
  });
});
