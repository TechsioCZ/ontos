import { StorefrontContentSchema } from "@app/commerce-storefront-api-contracts/product-content";
import { Schema } from "effect";

/** What a test's Content double needs to know of a published text. */
export interface ContentJson {
  readonly contentId: string;
  readonly language: string;
  readonly title: string;
  readonly useKey: string;
}

/** A fixture as the storefront decodes it, so every fixture is checked against the published contract. */
export const decodeContent = Schema.decodeUnknownSync(StorefrontContentSchema);

/** Published Content as the Storefront API edge answers it (`contents.read`), with the article's own blocks. */
export const publishedArticle = <const Overrides extends { readonly useKey: string }>(
  overrides: Overrides,
) => ({
  blocks: [
    {
      blockId: "perex",
      spans: [{ text: "Jak vybrat šroub, který venku vydrží.", type: "text" }],
      subjects: [],
      type: "paragraph",
    },
    { blockId: "materialy", level: 2, subjects: [], text: "Materiály", type: "heading" },
    {
      blockId: "text",
      spans: [
        { text: "Pro terasy volte ", type: "text" },
        { emphasis: "strong", text: "nerez A4", type: "text" },
        { text: ". Více na ", type: "text" },
        {
          link: {
            target: { type: "external", url: "https://www.akros.cz/", usable: true },
            text: "webu AKROS",
          },
          type: "link",
        },
        { text: ".", type: "text" },
      ],
      subjects: [],
      type: "paragraph",
    },
    {
      blockId: "seznam",
      items: [
        [{ text: "Nerez A2 do interiéru", type: "text" }],
        [{ text: "Nerez A4 k moři a bazénu", type: "text" }],
      ],
      subjects: [],
      type: "bulletList",
    },
  ],
  changePosition: 42,
  contentId: "44444444-4444-4444-8444-444444444444",
  dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
  kind: "ARTICLE",
  language: "cs",
  revisionId: "55555555-5555-4555-8555-555555555555",
  seo: {
    entries: [
      { field: "title", subjects: [], text: "Šrouby pro venkovní použití | AKROS" },
      { field: "description", subjects: [], text: "Průvodce výběrem venkovních šroubů." },
    ],
  },
  title: "Jak vybrat správný šroub pro venkovní použití",
  variantId: "66666666-6666-4666-8666-666666666666",
  ...overrides,
});

const dependencies = { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] };

/** One `contents.list` entry of a use with a published variant. */
export const publishedEntry = (useKey: string, language: string, contentId: string) => ({
  contentId,
  dependencies,
  language,
  outcome: "PUBLISHED" as const,
  revisionId: "55555555-5555-4555-8555-555555555555",
  useKey,
  variantId: "66666666-6666-4666-8666-666666666666",
});
