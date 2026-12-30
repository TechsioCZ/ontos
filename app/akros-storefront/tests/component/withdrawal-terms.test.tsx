import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";
import { PageBlocks } from "@/components/content-blocks";
import type { ArticleBlock } from "@/ontos/articles";
import { renderStorefront } from "../support/storefront";

afterEach(cleanup);

const articleFour: readonly ArticleBlock[] = [
  {
    blockId: "heading",
    level: 2,
    text: "IV. Odstoupení od smlouvy",
    type: "heading",
  },
  {
    blockId: "body",
    spans: [{ text: "Zákazník může odstoupit.", type: "text" }],
    type: "paragraph",
  },
];

it("adds the electronic withdrawal instruction and direct anchor link to Article IV of the terms", () => {
  renderStorefront(<PageBlocks blocks={articleFour} slug="obchodni-podminky" />);
  expect(screen.getByText(/elektronicky prostřednictvím tlačítka/u)).not.toBeNull();
  const link = screen.getByRole("link", { name: "Reklamace" });
  expect(link.getAttribute("href")).toBe("/cs/reklamace#odstoupeni-od-smlouvy");
});

it("keeps the published instruction when the terms already contain it and never adds it elsewhere", () => {
  const { unmount } = renderStorefront(
    <PageBlocks
      blocks={[
        ...articleFour,
        {
          blockId: "published",
          spans: [
            {
              text: "Odstoupení elektronicky prostřednictvím tlačítka „Odstoupit od smlouvy“.",
              type: "text",
            },
          ],
          type: "paragraph",
        },
      ]}
      slug="obchodni-podminky"
    />,
  );
  expect(screen.getAllByText(/elektronicky prostřednictvím tlačítka/u)).toHaveLength(1);
  unmount();
  renderStorefront(<PageBlocks blocks={articleFour} slug="gdpr" />);
  expect(screen.queryByText(/elektronicky prostřednictvím tlačítka/u)).toBeNull();
});
