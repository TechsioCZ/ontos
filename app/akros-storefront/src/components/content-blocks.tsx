import type { ReactNode } from "react";

import StoreLink from "@/components/store-link";
import { articleSlugOf } from "@/ontos/articles";
import type { ArticleBlock, ArticleSpans } from "@/ontos/articles";

type Span = ArticleSpans[number];
type LinkSpan = Extract<Span, { type: "link" }>;

const HEADINGS = { 2: "h2", 3: "h3", 4: "h4" } as const;

/**
 * Where a link of an article goes on this shop: another article, or a usable external address. A link the storefront
 * cannot place (a Product, Variant or category by its Catalog id, a refused address, other Content) stays plain text.
 */
const linkHref = ({ link }: LinkSpan): { external: boolean; href: string } | undefined => {
  const { target } = link;
  if (target.type === "external" && target.usable) {
    return { external: true, href: target.url };
  }
  if (target.type === "content" && target.usable) {
    const slug = articleSlugOf(target.useKey);
    return slug === undefined ? undefined : { external: false, href: `/blog/${slug}` };
  }
  return undefined;
};

const SpanText = ({ span }: { span: Span }) => {
  if (span.type === "text") {
    if (span.emphasis === "strong") {
      return <strong>{span.text}</strong>;
    }
    return span.emphasis === "emphasis" ? <em>{span.text}</em> : span.text;
  }
  const href = linkHref(span);
  if (href === undefined) {
    return span.link.text;
  }
  return href.external ? (
    <a href={href.href} rel="noopener noreferrer nofollow" target="_blank">
      {span.link.text}
    </a>
  ) : (
    <StoreLink href={href.href}>{span.link.text}</StoreLink>
  );
};

/**
 * A published revision never changes, so a part's place in its block is its identity there: `<block>-<position>`.
 * Plain text runs only: Content's text is never read as HTML or Markdown, and nothing is linked automatically.
 */
const keyed = <Part,>(owner: string, parts: readonly Part[]) =>
  parts.map((part, position) => ({ key: `${owner}-${position}`, part }));

const Spans = ({ owner, spans }: { owner: string; spans: ArticleSpans }) =>
  keyed(owner, spans).map(({ key, part }) => <SpanText key={key} span={part} />);

/**
 * Headings, paragraphs, lists and banners are the blog's blocks. A media placement names a Core Media asset the
 * storefront has no public address for (D23-G37); product data sheets, procedures, FAQs and placed blocks belong to
 * product and service pages, so the blog leaves them out.
 */
const Block = ({ block }: { block: ArticleBlock }): ReactNode => {
  if (block.type === "heading") {
    const Heading = HEADINGS[block.level];
    return <Heading>{block.text}</Heading>;
  }
  if (block.type === "paragraph") {
    return (
      <p>
        <Spans owner={block.blockId} spans={block.spans} />
      </p>
    );
  }
  if (block.type === "bulletList") {
    return (
      <ul>
        {keyed(block.blockId, block.items).map(({ key, part }) => (
          <li key={key}>
            <Spans owner={key} spans={part} />
          </li>
        ))}
      </ul>
    );
  }
  if (block.type === "banner") {
    return (
      <aside className="sf-article-banner">
        <strong>{block.headline}</strong>
        {block.text === undefined ? null : (
          <p>
            <Spans owner={block.blockId} spans={block.text} />
          </p>
        )}
      </aside>
    );
  }
  return null;
};

/** An article's body as Content published it, block by block. */
export const ContentBlocks = ({ blocks }: { blocks: readonly ArticleBlock[] }) =>
  blocks.map((block) => <Block block={block} key={block.blockId} />);
