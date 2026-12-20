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
    const article = articleOf(decodeContent(publishedArticle({ useKey: "blog-venkovni-srouby" })));
    expect(article).toMatchObject({
      perex: "Jak vybrat šroub, který venku vydrží.",
      seoDescription: "Průvodce výběrem venkovních šroubů.",
      seoTitle: "Šrouby pro venkovní použití | AKROS",
      slug: "venkovni-srouby",
    });
    expect(article?.blocks.map((block) => block.blockId)).toEqual(["materialy", "text", "seznam"]);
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
