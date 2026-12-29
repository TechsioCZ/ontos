import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import { Match, Option } from 'effect';

import { linkKey } from './content-links.ts';
import type { LinkIndex, PublishedLinkTarget } from './content-links.ts';
import type {
  RenderAttribution,
  RenderBlock,
  RenderContentSection,
  RenderGeneralBlock,
  RenderSource,
  MediaState,
  RenderSpan,
  RenderSpans,
} from './view/page-view.ts';

/** What the Media owner said of each asset a text places, by asset id; an asset not in it is blocked. */
export type MediaIndex = ReadonlyMap<string, MediaState>;

const BLOCKED: MediaState = { kind: 'BLOCKED_UPSTREAM' };

type Block = StorefrontContent['blocks'][number];
type PublishedSpans = readonly (
  | { readonly emphasis?: 'emphasis' | 'strong'; readonly text: string; readonly type: 'text' }
  | { readonly link: { readonly target: PublishedLinkTarget; readonly text: string }; readonly type: 'link' }
)[];

const hrefOf = (index: LinkIndex, target: PublishedLinkTarget): string | undefined =>
  linkKey(target).pipe(
    Option.flatMap((key) => Option.fromUndefinedOr(index.get(key))),
    Option.getOrUndefined,
  );

/**
 * Inline text, in its own order. A link whose target has no usable address is its text and nothing more: the words the
 * editor wrote stay, and so does their place in the sentence.
 */
const spansOf = (spans: PublishedSpans, index: LinkIndex): RenderSpans =>
  spans.map((span): RenderSpan => {
    if (span.type === 'text') {
      return { emphasis: span.emphasis, kind: 'text', text: span.text };
    }
    const href = hrefOf(index, span.link.target);
    return href === undefined
      ? { kind: 'text', text: span.link.text }
      : { external: span.link.target.type === 'external', href, kind: 'link', text: span.link.text };
  });

const spansIfAny = (spans: PublishedSpans | undefined, index: LinkIndex): RenderSpans | undefined =>
  spans === undefined ? undefined : spansOf(spans, index);

const sourceOf = (
  source: {
    readonly link?: { readonly target: PublishedLinkTarget; readonly text: string } | undefined;
    readonly text: string;
  },
  index: LinkIndex,
): RenderSource => ({
  href: source.link === undefined ? undefined : hrefOf(index, source.link.target),
  text: source.text,
});

/** Provenance exactly as published: a missing author, reviewer or method stays missing. */
const attributionOf = (
  attribution: NonNullable<StorefrontContent['attribution']>,
  index: LinkIndex,
): RenderAttribution => ({
  author: attribution.author,
  authorExperience: attribution.authorExperience,
  factualUpdatedOn: attribution.factualUpdatedOn,
  method: attribution.method,
  reviewer: attribution.reviewer,
  sources: (attribution.sources ?? []).map((source) => sourceOf(source, index)),
  testedOn: attribution.testedOn,
});

type Of<Type extends Block['type']> = Extract<Block, { readonly type: Type }>;

const tableOf = (block: Of<'comparisonTable'>, index: LinkIndex): RenderGeneralBlock => ({
  caption: spansIfAny(block.caption, index),
  columns: block.columns.map(({ header, key, unit }) => ({ header, key, unit })),
  firstRowIsHeader: block.firstRowIsHeader,
  id: block.blockId,
  kind: 'comparisonTable',
  rows: block.rows.map((row) => ({
    // A cell is looked up by its column key, and only an own entry is one: nothing is inherited into a table.
    cells: Object.fromEntries(
      block.columns.map(({ key }) => [key, Object.hasOwn(row.cells, key) ? spansOf(row.cells[key] ?? [], index) : []]),
    ),
    id: row.rowId,
    label: row.label,
    unit: row.unit,
  })),
});

const mediaOfBlock = (block: Of<'mediaPlacement'>, index: LinkIndex, media: MediaIndex): RenderGeneralBlock => ({
  alt: block.alt,
  caption: spansIfAny(block.caption, index),
  decorative: block.decorative === true,
  id: block.blockId,
  kind: 'mediaPlacement',
  media: media.get(block.assetRef.resourceId.toLowerCase()) ?? BLOCKED,
  summary: spansIfAny(block.summary, index),
  transcript: spansIfAny(block.transcript, index),
});

const some = (block: RenderGeneralBlock): Option.Option<RenderGeneralBlock> => Option.some(block);

const generalBlockOf = (block: Block, index: LinkIndex, media: MediaIndex): Option.Option<RenderGeneralBlock> =>
  Match.value(block).pipe(
    Match.discriminatorsExhaustive('type')({
      banner: () => Option.none(),
      blockReference: () => Option.none(),
      bulletList: (list) =>
        some({ id: list.blockId, items: list.items.map((item) => spansOf(item, index)), kind: 'bulletList' }),
      collectionItem: () => Option.none(),
      comparisonTable: (table) => some(tableOf(table, index)),
      heading: (heading) => some({ id: heading.blockId, kind: 'heading', level: heading.level, text: heading.text }),
      marketing: () => Option.none(),
      mediaPlacement: (placement) => some(mediaOfBlock(placement, index, media)),
      paragraph: (paragraph) =>
        some({ id: paragraph.blockId, kind: 'paragraph', spans: spansOf(paragraph.spans, index) }),
      procedure: (procedure) =>
        some({
          id: procedure.blockId,
          kind: 'procedure',
          steps: procedure.steps.map(({ spans }) => spansOf(spans, index)),
        }),
      questionAnswer: (question) =>
        some({
          answer: spansOf(question.answer, index),
          id: question.blockId,
          kind: 'questionAnswer',
          otherPhrasings: question.otherPhrasings ?? [],
          question: question.question,
        }),
      testResult: (result) =>
        some({
          conditions: result.conditions,
          findings: spansOf(result.findings, index),
          id: result.blockId,
          kind: 'testResult',
          method: result.method,
          source: result.source === undefined ? undefined : sourceOf(result.source, index),
          testedOn: result.testedOn,
        }),
    }),
  );

const referencedOf = (block: Of<'blockReference'>, index: LinkIndex, media: MediaIndex): Option.Option<RenderBlock> => {
  const { content } = block;
  // A placed block that is not published leaves its slot empty, and the page stays.
  return content.status === 'PUBLISHED'
    ? Option.some({
        attribution: content.attribution === undefined ? undefined : attributionOf(content.attribution, index),
        blocks: content.blocks.flatMap((inner) => Option.toArray(generalBlockOf(inner, index, media))),
        id: block.blockId,
        kind: 'blockReference',
        title: content.title,
      })
    : Option.none();
};

const blockOf = (block: Block, index: LinkIndex, media: MediaIndex): Option.Option<RenderBlock> =>
  Match.value(block).pipe(
    Match.discriminators('type')({
      banner: (banner) => {
        const href = banner.link === undefined ? undefined : hrefOf(index, banner.link.target);
        return Option.some<RenderBlock>({
          headline: banner.headline,
          href,
          id: banner.blockId,
          kind: 'banner',
          linkText: href === undefined ? undefined : banner.link?.text,
          text: spansIfAny(banner.text, index),
        });
      },
      blockReference: (reference) => referencedOf(reference, index, media),
      collectionItem: (item) =>
        Option.some<RenderBlock>({
          href: hrefOf(index, item.target),
          id: item.blockId,
          kind: 'collectionItem',
          label: item.label,
          text: spansIfAny(item.text, index),
        }),
      marketing: (marketing) =>
        Option.some<RenderBlock>({
          headline: marketing.headline,
          id: marketing.blockId,
          kind: 'marketing',
          sellingArgument: spansIfAny(marketing.sellingArgument, index),
          topicalText: spansIfAny(marketing.topicalText, index),
        }),
    }),
    Match.orElse((general) => generalBlockOf(general, index, media)),
  );

/**
 * The visible part of a published text: its title, attribution, legal context and every block of every type, in the
 * order they were published. Nothing is rendered from the SEO fields, the dependencies, the change position or the
 * references of a unit: those are for the head and for the owner, not for the reader, and a Product reference a
 * visitor may not see is never copied into what leaves the server.
 */
export const contentSectionOf = (
  content: StorefrontContent,
  index: LinkIndex,
  media: MediaIndex = new Map(),
): RenderContentSection => ({
  attribution: content.attribution === undefined ? undefined : attributionOf(content.attribution, index),
  blocks: content.blocks.flatMap((block) => Option.toArray(blockOf(block, index, media))),
  legal: content.legal === undefined ? undefined : { context: content.legal.context, purpose: content.legal.purpose },
  title: content.title,
});
