import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, rstest } from "@rstest/core";
import { legacyAddress } from "@/ontos/legacy-address";
import { Schema } from "effect";
import { buildLegacyRedirects } from "../../scripts/legacy-redirects.mts";

const sitemapFile = fileURLToPath(
  new URL("../../scripts/akros-legacy-sitemap.json", import.meta.url),
);
const decodeSitemap = Schema.decodeUnknownPromise(
  Schema.fromJsonString(
    Schema.Struct({ products: Schema.Array(Schema.String), texts: Schema.Array(Schema.String) }),
  ),
);
const copiedPagesFile = fileURLToPath(
  new URL("../../../scripts/demo/fixtures/akros-legacy-pages/posts.json", import.meta.url),
);
const decodeCopiedPages = Schema.decodeUnknownPromise(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ url: Schema.String }))),
);

const HELD_PAGES = [
  "filter",
  "kariera",
  "kategorie2",
  "kategorie3",
  "klicova-slova",
  "list",
  "motivation_sold_out",
  "nabidka-partnerskych-banneru",
  "optimalizator",
  "podkategorie-1-1",
  "podkategorie-2",
  "podkategorie-4",
  "svatky-26",
  "upozorneni3",
  "vyroba-skladovacich-systemu",
  "welcometext",
];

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
      ["/kategorie/srouby", "/kontakty"],
      ["srouby-din-914", "sroub-m-6-x-10-imbus-din-914-a2", "drzak"],
      ["srouby", "din-914", "drzaky", "prime-kontakty", "kontakty", "zrusena"],
    );
    expect(redirects).toEqual({
      categories: ["srouby srouby-din-914 sroub-m-6-x-10-imbus-din-914-a2 srouby din-914"],
      gone: ["drzak", "drzaky", "zrusena"],
      pages: ["/kontakty prime-kontakty kontakty"],
      products: [],
    });
  });

  it("prefers a target chosen by hand to the old category itself", () => {
    const { redirects } = build(["/kategorie/prime-kontakty"], [], ["prime-kontakty"]);
    expect(redirects.categories).toEqual([]);
    expect(redirects.pages).toEqual(["/kontakty prime-kontakty"]);
  });

  it("sends an information page copied from the old shop to its copy and leaves a held one gone", async () => {
    const copied = await decodeCopiedPages(await readFile(copiedPagesFile, "utf-8"));
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    try {
      const slugs = copied.map(({ url }) => new URL(url).pathname.slice(1));
      expect(slugs).toHaveLength(16);
      for (const slug of slugs) {
        expect(legacyAddress(`/${slug}`, "")).toEqual({ href: `/${slug}`, kind: "moved" });
      }
      // Test, foreign, empty and outdated pages wait for AKROS, so nothing may point to them.
      for (const slug of HELD_PAGES) {
        expect(slugs).not.toContain(slug);
        expect(legacyAddress(`/${slug}`, "")).toEqual({ kind: "gone" });
      }
    } finally {
      rstest.unstubAllEnvs();
    }
  });

  it("knows every address of the old sitemap", async () => {
    const sitemap = await decodeSitemap(await readFile(sitemapFile, "utf-8"));
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    try {
      const unknown = [...sitemap.products, ...sitemap.texts].filter(
        (slug) => legacyAddress(`/${slug}`, "") === undefined,
      );
      expect(unknown).toEqual([]);
      expect(legacyAddress("/kosik", "")).toBeUndefined();
    } finally {
      rstest.unstubAllEnvs();
    }
  });
});
