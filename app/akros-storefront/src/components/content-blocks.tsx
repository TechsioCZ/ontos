import { categoryReferenceId } from "@app/merchandise-storefront-contracts/category-reference";
import { cache, Fragment } from "react";
import { getCategoryTree, getCatalogPage } from "@/ontos/catalog-server";
import { requestChannel } from "@/ontos/channel";
import { getConfig } from "@/ontos/config";
import Image from "next/image";

import StoreLink from "@/components/store-link";
import { articleSlugOf, pageSlugOf } from "@/ontos/articles";
import type { Article, ArticleBlock, ArticleSpans } from "@/ontos/articles";

type Span = ArticleSpans[number];
type LinkSpan = Extract<Span, { type: "link" }>;

const HEADINGS = { 2: "h2", 3: "h3", 4: "h4" } as const;

// Resolve only records visible in this market; slugs may have changed since publication.
const categoryPaths = cache(async () => {
  const { legalEntityId } = getConfig();
  const tree = await getCategoryTree();
  return new Map(
    tree.map(({ id, slug }) => [categoryReferenceId(legalEntityId, id), `/kategorie/${slug}`]),
  );
});

const productPath = cache(async (id: string) => {
  const { model } = await getCatalogPage({ pageSize: 1, productIds: [id] });
  const product = model.getProductById(id);
  return product && `/produkt/${product.slug}`;
});

const CatalogLink = async ({ link }: LinkSpan) => {
  if ((await requestChannel()) === "B2B") {
    return link.text;
  }
  const { target } = link;
  let path: string | undefined;
  try {
    if (target.type === "productCategory") {
      const paths = await categoryPaths();
      path = paths.get(target.productCategoryRef.resourceId);
    } else if (target.type === "product") {
      path = await productPath(target.productRef.resourceId);
    }
  } catch {
    // A catalog outage must not take the article down.
    return link.text;
  }
  return path === undefined ? link.text : <StoreLink href={path}>{link.text}</StoreLink>;
};

const linkHref = ({ link }: LinkSpan): { external: boolean; href: string } | undefined => {
  const { target } = link;
  if (
    target.type === "external" &&
    target.usable &&
    /^(?:https?:\/\/|mailto:|tel:)/iu.test(target.url)
  ) {
    return { external: true, href: target.url };
  }
  if (target.type === "content" && target.usable) {
    const page = pageSlugOf(target.useKey);
    if (page !== undefined) {
      return { external: false, href: `/${page}` };
    }
    const slug = articleSlugOf(target.useKey);
    return slug === undefined ? undefined : { external: false, href: `/blog/${slug}` };
  }
  return undefined;
};

// Contact details remain editable as plain text. Only a complete address or Czech
// phone number can become a contact action, never an arbitrary URL or protocol.
const contactHref = (text: string): string | undefined => {
  if (/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/iu.test(text)) {
    return "mailto:".concat(text);
  }
  if (/^(?:\+420 )?[2-9]\d{2} \d{3} \d{3}$/u.test(text)) {
    const digits = text.replaceAll(" ", "");
    return "tel:".concat(digits.startsWith("+") ? digits : "+420".concat(digits));
  }
  return undefined;
};

const SpanText = ({ contacts, span }: { contacts?: boolean; span: Span }) => {
  if (span.type === "text") {
    const contact = contacts === true ? contactHref(span.text) : undefined;
    if (contact !== undefined) {
      return <a href={contact}>{span.text}</a>;
    }
    if (span.emphasis === "strong") {
      return <strong>{span.text}</strong>;
    }
    return span.emphasis === "emphasis" ? <em>{span.text}</em> : span.text;
  }
  if (span.link.target.type === "productCategory" || span.link.target.type === "product") {
    return <CatalogLink {...span} />;
  }
  const href = linkHref(span);
  if (href === undefined) {
    return span.link.text;
  }
  return href.external ? (
    <a href={href.href} rel="noopener noreferrer" target="_blank">
      {span.link.text}
    </a>
  ) : (
    <StoreLink href={href.href}>{span.link.text}</StoreLink>
  );
};

/**
 * A published revision never changes, so a part's place in its block is its identity there: `<block>-<position>`.
 * Content's text is never read as HTML or Markdown.
 */
const keyed = <Part,>(owner: string, parts: readonly Part[]) =>
  parts.map((part, position) => ({ key: `${owner}-${position}`, part }));

export const Spans = ({
  contacts = false,
  owner,
  spans,
}: {
  contacts?: boolean;
  owner: string;
  spans: ArticleSpans;
}) => (
  <span>
    {keyed(owner, spans).map(({ key, part }) => (
      <SpanText contacts={contacts} key={key} span={part} />
    ))}
  </span>
);

export const ArticleDate = ({ date }: { date: string | undefined }) => {
  if (date === undefined) {
    return null;
  }
  const [year, month, day] = date.split("-");
  return (
    <small>
      Aktualizováno{" "}
      <time dateTime={date}>
        {Number(day)}. {Number(month)}. {year}
      </time>
    </small>
  );
};

const Table = ({ block }: { block: Extract<ArticleBlock, { type: "comparisonTable" }> }) => {
  const labels = block.rows.some((row) => row.label !== undefined || row.unit !== undefined);
  const headers = block.columns.some(
    (column) => column.header !== undefined || column.unit !== undefined,
  );
  const richHeader = block.firstRowIsHeader ? block.rows[0] : undefined;
  const renderRow = (row: (typeof block.rows)[number]) => (
    <tr key={row.rowId}>
      {labels && (
        <th scope="row">
          {row.label}
          {row.unit !== undefined && ` (${row.unit})`}
        </th>
      )}
      {block.columns.map(({ key }) => {
        const cell = Object.hasOwn(row.cells, key) ? row.cells[key] : undefined;
        const value = cell && <Spans owner={key} spans={cell} />;
        return row === richHeader ? (
          <th key={key} scope="col">
            {value}
          </th>
        ) : (
          <td key={key}>{value}</td>
        );
      })}
    </tr>
  );
  return (
    <div className="sf-article-table">
      <table>
        {block.caption && (
          <caption>
            <Spans owner="caption" spans={block.caption} />
          </caption>
        )}
        {(headers || richHeader) && (
          <thead>
            {headers && (
              <tr>
                {labels && <th scope="col">Parametr</th>}
                {block.columns.map((column) => (
                  <th key={column.key} scope="col">
                    {column.header}
                    {column.unit !== undefined && ` (${column.unit})`}
                  </th>
                ))}
              </tr>
            )}
            {richHeader && renderRow(richHeader)}
          </thead>
        )}
        <tbody>{block.rows.slice(richHeader ? 1 : 0).map(renderRow)}</tbody>
      </table>
    </div>
  );
};

const ResultBlock = ({ block }: { block: Extract<ArticleBlock, { type: "testResult" }> }) => (
  <aside className="sf-article-banner">
    {block.testedOn !== undefined && (
      <p>
        Datum testu: <time dateTime={block.testedOn}>{block.testedOn}</time>
      </p>
    )}
    {block.method !== undefined && <p>Metoda: {block.method}</p>}
    {block.conditions !== undefined && <p>Podmínky: {block.conditions}</p>}
    <p>
      <Spans owner="findings" spans={block.findings} />
    </p>
    {block.source && (
      <p>
        Zdroj: {block.source.text}{" "}
        {block.source.link && <SpanText span={{ link: block.source.link, type: "link" }} />}
      </p>
    )}
  </aside>
);

// Public company pages admit the original Content route, not a sessionless optimizer request.
export const ArticleImage = async ({
  image,
  sizes,
}: {
  image: NonNullable<Article["coverImage"]>;
  sizes?: string;
}) => (
  <Image
    alt={image.alt}
    className="sf-article-image"
    height={image.height}
    loading="lazy"
    sizes={sizes ?? `(max-width: ${image.width}px) 100vw, ${image.width}px`}
    src={image.path}
    unoptimized={(await requestChannel()) === "B2B"}
    width={image.width}
  />
);
const Media = ({ block }: { block: Extract<ArticleBlock, { type: "mediaPlacement" }> }) => (
  <figure>
    {block.image ? (
      <ArticleImage image={block.image} />
    ) : (
      !block.decorative && <p>Médium není dostupné. {block.alt}</p>
    )}
    {block.purpose !== undefined && <p>{block.purpose}</p>}
    {block.summary && (
      <p>
        <Spans owner="summary" spans={block.summary} />
      </p>
    )}
    {block.transcript && (
      <p>
        <Spans owner="transcript" spans={block.transcript} />
      </p>
    )}
    {block.caption && (
      <figcaption>
        <Spans owner="caption" spans={block.caption} />
      </figcaption>
    )}
  </figure>
);

const Banner = ({ block }: { block: Extract<ArticleBlock, { type: "banner" }> }) => (
  <aside className="sf-article-banner">
    <strong>{block.headline}</strong>
    {block.text === undefined ? null : (
      <p>
        <Spans owner={block.blockId} spans={block.text} />
      </p>
    )}
    {block.link && <SpanText span={{ link: block.link, type: "link" }} />}
  </aside>
);

/** A page's lone link line is a section title on the legal index, as on akros.cz. */
const isIndexTitle = (
  block: Extract<ArticleBlock, { type: "paragraph" }>,
  page: string | undefined,
) =>
  page === "obchodni-podminky-rozcestnik" &&
  block.spans.length === 1 &&
  block.spans[0]?.type === "link";

const Paragraph = ({
  block,
  page,
}: {
  block: Extract<ArticleBlock, { type: "paragraph" }>;
  page: string | undefined;
}) => {
  const body = <Spans contacts={page !== undefined} owner={block.blockId} spans={block.spans} />;
  return isIndexTitle(block, page) ? <h2>{body}</h2> : <p>{body}</p>;
};

const BulletList = ({
  block,
  page,
}: {
  block: Extract<ArticleBlock, { type: "bulletList" }>;
  page: string | undefined;
}) => (
  <ul>
    {keyed(block.blockId, block.items).map(({ key, part }) => (
      <li key={key}>
        <Spans contacts={page !== undefined} owner={key} spans={part} />
      </li>
    ))}
  </ul>
);

const Block = ({ block, page }: { block: ArticleBlock; page?: string }) => {
  if (block.type === "heading") {
    const Heading = HEADINGS[block.level];
    return <Heading>{block.text}</Heading>;
  }
  if (block.type === "paragraph") {
    return <Paragraph block={block} page={page} />;
  }
  if (block.type === "bulletList") {
    return <BulletList block={block} page={page} />;
  }
  if (block.type === "procedure") {
    return (
      <ol>
        {keyed(block.blockId, block.steps).map(({ key, part }) => (
          <li key={key}>
            <Spans owner={key} spans={part.spans} />
          </li>
        ))}
      </ol>
    );
  }
  if (block.type === "comparisonTable") {
    return <Table block={block} />;
  }
  if (block.type === "testResult") {
    return <ResultBlock block={block} />;
  }
  if (block.type === "mediaPlacement") {
    return <Media block={block} />;
  }
  if (block.type === "questionAnswer") {
    return (
      <section className="sf-article-question">
        <h3>{block.question}</h3>
        {block.otherPhrasings?.map((phrase) => (
          <p key={phrase}>{phrase}</p>
        ))}
        <p>
          <Spans owner={block.blockId} spans={block.answer} />
        </p>
      </section>
    );
  }
  if (block.type === "blockReference") {
    const { content } = block;
    return content.status === "PUBLISHED" ? (
      <section className="sf-content-section">
        <h2>{content.title}</h2>
        {content.blocks.map((part) => (
          <Block block={part} key={part.blockId} />
        ))}
      </section>
    ) : (
      <p>Tato část článku není dostupná.</p>
    );
  }
  if (block.type === "banner") {
    return <Banner block={block} />;
  }
  if (block.type === "marketing") {
    return (
      <aside className="sf-article-banner">
        <strong>{block.headline}</strong>
        {block.sellingArgument && (
          <p>
            <Spans owner="argument" spans={block.sellingArgument} />
          </p>
        )}
        {block.topicalText && (
          <p>
            <Spans owner="topic" spans={block.topicalText} />
          </p>
        )}
      </aside>
    );
  }
  if (block.type === "collectionItem") {
    return (
      <p>
        <SpanText
          span={{
            link: { target: block.target, text: block.label ?? "Položka kolekce" },
            type: "link",
          }}
        />{" "}
        {block.text && <Spans owner={block.blockId} spans={block.text} />}
      </p>
    );
  }
  return block satisfies never;
};

/** Article IV of the AKROS terms carries the statutory online-withdrawal instruction and links to its button. */
const blockPlainText = (block: ArticleBlock): string => {
  if (block.type === "heading") {
    return block.text;
  }
  if (block.type === "paragraph") {
    return block.spans.map((span) => (span.type === "text" ? span.text : span.link.text)).join("");
  }
  return "";
};

const isArticleFourHeading = (block: ArticleBlock): boolean =>
  /^IV\.\s*Odstoupen/iu.test(blockPlainText(block).trim());

const withdrawalTermsAfter = (block: ArticleBlock, slug: string, alreadyPresent: boolean) =>
  slug === "obchodni-podminky" && !alreadyPresent && isArticleFourHeading(block) ? (
    <p className="sf-withdrawal-terms-instruction">
      Od kupní smlouvy můžete rovněž odstoupit elektronicky prostřednictvím tlačítka „Odstoupit od
      smlouvy“, které naleznete na stránce{" "}
      <StoreLink href="/reklamace#odstoupeni-od-smlouvy">Reklamace</StoreLink>. Po odeslání
      prohlášení Vám bez zbytečného odkladu potvrdíme jeho přijetí prostřednictvím elektronické
      pošty, včetně jeho obsahu a data a času odeslání.
    </p>
  ) : null;

/** Keep adjacent page photos in their source order and let them wrap as a gallery. */
export const PageBlocks = ({ blocks, slug }: { blocks: readonly ArticleBlock[]; slug: string }) => {
  const hasWithdrawalInstruction = blocks.some((block) =>
    blockPlainText(block).includes("elektronicky prostřednictvím tlačítka"),
  );
  const groups: ArticleBlock[][] = [];
  for (const block of blocks) {
    const previous = groups.at(-1);
    if (block.type === "mediaPlacement" && previous?.[0]?.type === "mediaPlacement") {
      previous.push(block);
    } else {
      groups.push([block]);
    }
  }
  return (
    <div className="sf-content-section sf-page-body" data-page={slug}>
      {groups.map((group) => {
        const [first] = group;
        if (first === undefined) {
          return null;
        }
        if (group.length === 1) {
          return (
            <Fragment key={first.blockId}>
              <Block block={first} page={slug} />
              {withdrawalTermsAfter(first, slug, hasWithdrawalInstruction)}
            </Fragment>
          );
        }
        return (
          <div className="sf-page-photos" key={first.blockId}>
            {group.map((block) => (
              <Block block={block} key={block.blockId} />
            ))}
          </div>
        );
      })}
    </div>
  );
};

/** An article's body as Content published it, block by block. */
export const ContentBlocks = ({ blocks }: { blocks: readonly ArticleBlock[] }) => (
  <div className="sf-content-section">
    {blocks.map((block) => (
      <Block block={block} key={block.blockId} />
    ))}
  </div>
);
