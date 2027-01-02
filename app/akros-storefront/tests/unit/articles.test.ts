import { describe, expect, it } from "@rstest/core";

import { articleOf, articleSlugOf, articleUseKey } from "@/ontos/articles";
import { decodeContent, publishedArticle } from "../support/content-fixture";

describe("blog articles are Content on blog-<slug> uses", () => {
  it("maps a use key to its slug and back, and refuses anything else", () => {
    expect(articleSlugOf("blog-nerez-a2-vs-a4")).toBe("nerez-a2-vs-a4");
    expect(articleSlugOf("about-us")).toBeUndefined();
    expect(articleSlugOf("blog-")).toBeUndefined();
    expect(articleUseKey("nerez-a2-vs-a4")).toBe("blog-nerez-a2-vs-a4");
    expect(articleUseKey("../about-us")).toBeUndefined();
    expect(articleUseKey("a".repeat(116))).toBeUndefined();
  });

  it("takes the first paragraph as the perex and the SEO entries as metadata", () => {
    const source = publishedArticle({ useKey: "blog-venkovni-srouby" });
    const article = articleOf(decodeContent(source));
    expect(article).toMatchObject({
      perex: source.blocks[0].spans?.[0]?.text,
      seoDescription: source.seo.entries[1].text,
      seoTitle: "Šrouby pro venkovní použití",
      slug: "venkovni-srouby",
    });
    expect(article?.blocks.map((block) => block.blockId)).toEqual(["materialy", "text", "seznam"]);
  });

  it("drops the old shop's name and markup from imported SEO texts", () => {
    const source = publishedArticle({ useKey: "blog-o-nas" });
    const [title, description, ...others] = source.seo.entries;
    const entries = [
      { ...title, text: "O nás | AKROS b2c" },
      { ...description, text: "<p>Specialista na nerez.</p>" },
      ...others,
    ];
    expect(articleOf(decodeContent({ ...source, seo: { ...source.seo, entries } }))).toMatchObject({
      seoDescription: "Specialista na nerez.",
      seoTitle: "O nás",
    });
  });

  it("is no article unless Content calls it one and it is about no product", () => {
    expect(
      articleOf(decodeContent(publishedArticle({ kind: "PAGE", useKey: "blog-o-nas" }))),
    ).toBeUndefined();
    expect(
      articleOf(
        decodeContent(
          publishedArticle({
            subject: { productId: "11111111-1111-4111-8111-111111111111" },
            useKey: "blog-produkt",
          }),
        ),
      ),
    ).toBeUndefined();
  });
});
