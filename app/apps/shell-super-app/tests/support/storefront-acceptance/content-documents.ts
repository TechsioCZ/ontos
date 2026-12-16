import type { Schema } from 'effect';

import { xssPayloads } from './scanners.ts';

/*
 * The editorial documents of the composed world, as the payloads Content's own `save-revision` Action takes. A runner
 * expects exactly the texts written here, so a page is compared with what the editor published and never with what the
 * page itself says.
 */

const CATALOG_MODULE = 'commerce.catalog';
const CONTENT_MODULE = 'commerce.content';

const text = (value: string) => ({ text: value, type: 'text' as const });
const paragraph = (blockId: string, value: string) => ({ blockId, spans: [text(value)], type: 'paragraph' as const });

/** A document of one paragraph that states its title and language. */
export const plainDocument = (title: string, language: string) => ({
  blocks: [paragraph('intro', `${title} (${language})`)],
  title: `${title} (${language})`,
});

/** The visible texts of the article, by what they are: a page shows each in its first HTML. */
export const articleTexts = {
  caption: 'Rozměry podle velikosti',
  cells: ['40 cm', '80 cm'],
  column: 'Šířka',
  heading: 'Postup výběru',
  intro: 'Začněte výběrem velikosti.',
  linkContent: 'o naší společnosti',
  linkExternal: 'podrobný návod',
  linkProduct: 'vzorový produkt',
  placed: 'Sdílené upozornění prodejce.',
  rows: ['Malý', 'Velký'],
  seoTitle: 'SEO titulek vzorového článku',
  steps: ['Změřte místo.', 'Porovnejte rozměry.'],
  title: 'Jak vybrat správnou velikost',
  /** The text of the named block that is never published: a page must not show it. */
  unplaced: 'Nevydané upozornění prodejce.',
} as const;

export const externalGuide = 'https://example.test/navod';

export interface ArticleReferences {
  readonly contentLink: { readonly resourceId: string; readonly tenantId: string; readonly useKey: string };
  readonly placedVariantId: string;
  readonly productId: string;
  readonly tenantId: string;
  readonly unplacedVariantId: string;
}

const namedBlock = (blockId: string, variantId: string, tenantId: string) => ({
  blockId,
  blockVariantRef: {
    moduleId: CONTENT_MODULE,
    resourceId: variantId,
    resourceType: 'commerce.content.content-variant',
    tenantId,
  },
  type: 'blockReference' as const,
});

/** An article with a heading, links of every target a page can resolve, a procedure, a table and two placed blocks. */
export const articleDocument = ({
  contentLink,
  placedVariantId,
  productId,
  tenantId,
  unplacedVariantId,
}: ArticleReferences) => ({
  blocks: [
    { blockId: 'steps-heading', level: 2, text: articleTexts.heading, type: 'heading' as const },
    {
      blockId: 'intro',
      spans: [
        text(`${articleTexts.intro} Viz `),
        {
          link: {
            target: {
              productRef: {
                moduleId: CATALOG_MODULE,
                resourceId: productId,
                resourceType: 'commerce.catalog.product',
                tenantId,
              },
              type: 'product',
            },
            text: articleTexts.linkProduct,
          },
          type: 'link' as const,
        },
        text(', '),
        {
          link: {
            target: {
              contentRef: {
                moduleId: CONTENT_MODULE,
                resourceId: contentLink.resourceId,
                resourceType: 'commerce.content.content',
                tenantId: contentLink.tenantId,
              },
              type: 'content',
              useKey: contentLink.useKey,
            },
            text: articleTexts.linkContent,
          },
          type: 'link' as const,
        },
        text(' a '),
        { link: { target: { type: 'external', url: externalGuide }, text: articleTexts.linkExternal }, type: 'link' },
        text('.'),
      ],
      type: 'paragraph' as const,
    },
    {
      blockId: 'procedure',
      steps: articleTexts.steps.map((step) => ({ spans: [text(step)] })),
      type: 'procedure' as const,
    },
    {
      blockId: 'sizes',
      caption: [text(articleTexts.caption)],
      columns: [{ header: articleTexts.column, key: 'width' }],
      rows: articleTexts.rows.map((label, index) => ({
        cells: { width: [text(articleTexts.cells[index] ?? '')] },
        label,
        rowId: `size-${index + 1}`,
      })),
      type: 'comparisonTable' as const,
    },
    namedBlock('placed', placedVariantId, tenantId),
    namedBlock('unplaced', unplacedVariantId, tenantId),
  ],
  seo: { entries: [{ field: 'title', text: articleTexts.seoTitle }] },
  title: articleTexts.title,
});

/** The labels of the manually ordered collection, in its order. */
export const collectionLabels = {
  external: 'Návod k výběru',
  hidden: 'Položka bez nabídky',
  page: 'O naší společnosti',
  product: 'Vybraný produkt',
} as const;

const productTargetOf = (resourceId: string, tenantId: string) => ({
  productRef: { moduleId: CATALOG_MODULE, resourceId, resourceType: 'commerce.catalog.product', tenantId },
  type: 'product' as const,
});

const collectionItem = (blockId: keyof typeof collectionLabels, target: Schema.JsonObject) => ({
  blockId,
  label: collectionLabels[blockId],
  target,
  type: 'collectionItem' as const,
});

/** A collection of a shown Product, a Product Assortment denies, a published Content page and an external guide. */
export const collectionDocument = ({
  contentLink,
  hiddenProductId,
  productId,
  tenantId,
  title,
}: {
  readonly contentLink: ArticleReferences['contentLink'];
  readonly hiddenProductId: string;
  readonly productId: string;
  readonly tenantId: string;
  readonly title: string;
}) => {
  const page = {
    contentRef: {
      moduleId: CONTENT_MODULE,
      resourceId: contentLink.resourceId,
      resourceType: 'commerce.content.content',
      tenantId: contentLink.tenantId,
    },
    type: 'content' as const,
    useKey: contentLink.useKey,
  };
  return {
    blocks: [
      collectionItem('product', productTargetOf(productId, tenantId)),
      collectionItem('hidden', productTargetOf(hiddenProductId, tenantId)),
      collectionItem('page', page),
      collectionItem('external', { type: 'external', url: externalGuide }),
    ],
    title,
  };
};

export const noticeDocument = (value: string) => ({
  blocks: [paragraph('notice', value)],
  title: 'Upozornění prodejce',
});

const payload = (id: string) => xssPayloads.find((entry) => entry.id === id)?.text ?? id;

/** Where each hostile text is written, so a test knows the exact words a safe page shows as words. */
export const hostileTexts = {
  attribute: payload('attribute-breakout'),
  cell: payload('img-onerror'),
  jsonLd: payload('json-ld-breakout'),
  link: payload('svg-onload'),
  paragraph: [payload('script-element'), payload('javascript-url'), payload('template-literal')],
  separators: payload('line-separator'),
  title: `Nebezpečný text ${payload('json-ld-breakout')}`,
} as const;

export { XSS_FLAG as hostileFlag } from './scanners.ts';

/** An article whose every editor-written field is hostile: title, text, link text, table and the SEO fields. */
export const hostileDocument = () => ({
  blocks: [
    { blockId: 'heading', level: 2, text: hostileTexts.attribute, type: 'heading' as const },
    {
      blockId: 'words',
      spans: [
        ...hostileTexts.paragraph.map((value) => text(`${value} `)),
        text(hostileTexts.separators),
        { link: { target: { type: 'external', url: externalGuide }, text: hostileTexts.link }, type: 'link' as const },
      ],
      type: 'paragraph' as const,
    },
    {
      blockId: 'table',
      columns: [{ header: hostileTexts.attribute, key: 'value' }],
      rows: [{ cells: { value: [text(hostileTexts.cell)] }, label: hostileTexts.jsonLd, rowId: 'row' }],
      type: 'comparisonTable' as const,
    },
  ],
  seo: {
    entries: [
      { field: 'title', text: hostileTexts.title },
      { field: 'description', text: hostileTexts.attribute },
      { field: 'shareTitle', text: hostileTexts.jsonLd },
    ],
    publisher: { name: hostileTexts.jsonLd },
  },
  title: hostileTexts.title,
});
