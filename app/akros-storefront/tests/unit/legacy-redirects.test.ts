import { describe, expect, it, rstest } from "@rstest/core";
import { legacyAddress } from "@/ontos/legacy-address";
import { buildLegacyRedirects } from "../../scripts/legacy-redirects.mts";
import sitemap from "../../scripts/akros-legacy-sitemap.json";

const build = (live: string[], products: string[], texts: string[] = []) =>
  buildLegacyRedirects({
    categories: [
      { id: "1", slug: "srouby" },
      { id: "2", parentId: "1", slug: "din-914" },
      { id: "3", slug: "drzaky" },
    ],
    live: new Set(live),
    pages: new Map([["prime-kontakty", "/kontakty"]]),
    products: [
      {
        categoryId: "2",
        id: 100,
        slug: "srouby-din-914",
        variants: [
          { id: 12, label: "šroub M 8 x 20, ISO 4027/A2" },
          { id: 10, label: "šroub M 6 x 10,(imbus), DIN 914/A2" },
          { id: 11, label: "redukce 129.0/ 85.0x2.0" },
        ],
      },
      { categoryId: "3", id: 200, slug: "drzak", variants: [] },
    ],
    sitemap: { products, texts },
  });

describe("legacy redirects", () => {
  it("names a variant by its slug, its dimensions or its place between two certain ones", () => {
    const { redirects, report } = build(
      ["/produkt/srouby-din-914"],
      [
        "srouby-din-914",
        "sroub-m-6-x-10-imbus-din-914-a2",
        "redukce-12985x20",
        "sroub-m-8-x-20-din-914-a2",
      ],
    );
    expect(redirects.products).toEqual([
      "srouby-din-914 srouby-din-914 10:sroub-m-6-x-10-imbus-din-914-a2 11:redukce-12985x20 12:sroub-m-8-x-20-din-914-a2",
    ]);
    expect(report.unmatched).toEqual([]);
  });

  it("sends a variant it cannot name to its product instead of guessing", () => {
    const { redirects, report } = build(
      ["/produkt/srouby-din-914"],
      [
        "srouby-din-914",
        "sroub-m-6-x-10-imbus-din-914-a2",
        "neco",
        "redukce-12985x20",
        "sroub-m-8-x-20-din-914-a2",
      ],
    );
    expect(redirects.products).toEqual([
      "srouby-din-914 srouby-din-914 10:sroub-m-6-x-10-imbus-din-914-a2 neco redukce-12985x20 12:sroub-m-8-x-20-din-914-a2",
    ]);
    expect(report.unmatched).toEqual(["neco", "redukce-12985x20"]);
  });

  it("falls back to the nearest open category, then to gone", () => {
    const { redirects } = build(
      ["/kategorie/srouby"],
      ["srouby-din-914", "sroub-m-6-x-10-imbus-din-914-a2", "drzak"],
      ["srouby", "din-914", "drzaky", "prime-kontakty", "zrusena"],
    );
    expect(redirects).toEqual({
      categories: ["srouby srouby-din-914 sroub-m-6-x-10-imbus-din-914-a2 srouby din-914"],
      gone: ["drzak", "drzaky", "zrusena"],
      pages: ["/kontakty prime-kontakty"],
      products: [],
    });
  });

  it("knows every address of the old sitemap, except pages that kept their name", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    try {
      const unknown = [...sitemap.products, ...sitemap.texts].filter(
        (slug) => legacyAddress(`/${slug}`, "") === undefined,
      );
      expect(unknown.toSorted()).toEqual([
        "doprava-a-platba",
        "formular-pro-odstoupeni",
        "gdpr",
        "kontakty",
        "moznosti-vyroby",
        "o-nas",
        "obchodni-podminky",
        "obchodni-podminky-rozcestnik",
        "partnersky-program",
        "reklamace",
      ]);
      expect(legacyAddress("/kosik", "")).toBeUndefined();
    } finally {
      rstest.unstubAllEnvs();
    }
  });
});
