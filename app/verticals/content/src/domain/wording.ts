import type { ContentDocument } from '@app/content-contracts/document';
import type { ContentLink, Spans } from '@app/content-contracts/document/inline';
import type { ExternalUrl } from '@app/content-contracts/external-url';
import { Match, Predicate, Result } from 'effect';

import { ContentUnavailable, WordingNotStatable } from '../../shared/content-errors.ts';

/** The longest wording a Privacy Notice Version holds. Longer wording needs an Evidence Artifact on Privacy's side. */
const NOTICE_WORDING_LIMIT = 100_000;
/**
 * The longest wording that is stated at all, far above any text a person reads. Table headers repeat on every row and a
 * block repeats at every place, so the stated length is bounded while it is written, not by the size of the documents.
 */
const WORDING_MAX_LENGTH = 1_000_000;
/**
 * Answered with every wording. Raise it with any change that makes stored revisions read differently here, so the
 * change shows beside the text it changed.
 */
export const WORDING_RENDERING_VERSION = 1;

type Block = ContentDocument['blocks'][number];
type Table = Extract<Block, { readonly type: 'comparisonTable' }>;
type AssetRef = Extract<Block, { readonly type: 'mediaPlacement' }>['assetRef'];

const withUnit = (text: string, unit: string | undefined) => (unit === undefined ? text : `${text} (${unit})`);

type PlacedBlock = Exclude<Block, { readonly type: 'blockReference' }>;

/**
 * The lines of one block; an absent or empty line states nothing. Every address a line writes is recorded as it is
 * written, so the list beside the text is exactly the addresses in it, in their order.
 */
const blockLinesRecording = (urls: Set<ExternalUrl>): ((block: PlacedBlock) => Iterable<string | undefined>) => {
  const address = (url: ExternalUrl) => {
    urls.add(url);
    return `<${url}>`;
  };
  /** Only an external link has an address; a link to a record of Content or Catalog reads as its words. */
  const linkWording = ({ target, text }: ContentLink): string =>
    target.type === 'external' ? `${text} ${address(target.url)}` : text;
  const spansWording = (spans: Spans): string =>
    spans.map((span) => (span.type === 'text' ? span.text : linkWording(span.link))).join('');
  const optionalSpans = (spans: Spans | undefined) => (spans === undefined ? undefined : spansWording(spans));

  /**
   * Row by row, every cell under its column header and unit. Columns give the order: stored cells have none. Headers and
   * units repeat on every row, so a small table can be long: each line is made only when it is taken.
   *
   * @yields {string | undefined} The caption, then each row's label and cells.
   */
  const tableLines = function* tableLines({ caption, columns, rows }: Table) {
    yield optionalSpans(caption);
    for (const row of rows) {
      yield row.label === undefined ? row.unit : withUnit(row.label, row.unit);
      for (const column of columns) {
        const cell = row.cells[column.key];
        if (column.header === undefined) {
          yield column.unit;
          yield optionalSpans(cell);
          continue;
        }
        const header = `${withUnit(column.header, column.unit)}:`;
        yield cell === undefined ? header : `${header} ${spansWording(cell)}`;
      }
    }
  };

  return Match.type<PlacedBlock>().pipe(
    Match.discriminatorsExhaustive('type')({
      banner: ({ headline, link, text }) => [
        headline,
        optionalSpans(text),
        link === undefined ? undefined : linkWording(link),
      ],
      bulletList: ({ items }) => items.map((item) => `- ${spansWording(item)}`),
      collectionItem: ({ label, target, text }) => [
        [label, target.type === 'external' ? address(target.url) : undefined]
          .filter((part) => part !== undefined)
          .join(' '),
        optionalSpans(text),
      ],
      comparisonTable: tableLines,
      heading: ({ text }) => [text],
      marketing: ({ headline, sellingArgument, topicalText }) => [
        headline,
        optionalSpans(sellingArgument),
        optionalSpans(topicalText),
      ],
      mediaPlacement: ({ alt, caption, summary, transcript }) => [
        alt,
        optionalSpans(caption),
        optionalSpans(summary),
        optionalSpans(transcript),
      ],
      paragraph: ({ spans }) => [spansWording(spans)],
      procedure: ({ steps }) => steps.map((step, index) => `${index + 1}. ${spansWording(step.spans)}`),
      questionAnswer: ({ answer, otherPhrasings = [], question }) => [
        question,
        ...otherPhrasings,
        spansWording(answer),
      ],
      testResult: ({ conditions, findings, method, source, testedOn }) => [
        spansWording(findings),
        method,
        conditions,
        testedOn,
        source?.text,
        source?.link === undefined ? undefined : linkWording(source.link),
      ],
    }),
  );
};

/** The block variants a revision places, each once, in the order of its first place. */
export const referencedBlockVariantIds = ({ blocks }: ContentDocument): readonly string[] => [
  ...new Set(blocks.flatMap((block) => (block.type === 'blockReference' ? [block.blockVariantRef.resourceId] : []))),
];

type Refusal = InstanceType<typeof ContentUnavailable> | InstanceType<typeof WordingNotStatable>;

const unreadable = Result.fail(new ContentUnavailable({ code: 'content_read_unavailable' }));

/** A collection entry that is only a link to a record has no words and no address here: it would leave no trace. */
const isWithoutWords = (block: PlacedBlock) =>
  block.type === 'collectionItem' &&
  block.target.type !== 'external' &&
  block.label === undefined &&
  block.text === undefined;

const placedParts = (placed: ContentDocument | undefined): readonly Result.Result<PlacedBlock | string, Refusal>[] =>
  placed === undefined
    ? [unreadable]
    : [
        Result.succeed(placed.title),
        ...placed.blocks.map((block) => (block.type === 'blockReference' ? unreadable : Result.succeed(block))),
      ];

/** The title and blocks of the page in order, each placed block as its own title and blocks where it is placed. */
const partsInOrder = (
  page: ContentDocument,
  blocksByVariantId: ReadonlyMap<string, ContentDocument>,
): readonly Result.Result<PlacedBlock | string, Refusal>[] => [
  Result.succeed(page.title),
  ...page.blocks.flatMap((block) =>
    block.type === 'blockReference'
      ? placedParts(blocksByVariantId.get(block.blockVariantRef.resourceId))
      : [Result.succeed(block)],
  ),
];

/** What a revision publishes: its text and, beside it, what the text alone does not tell. */
export interface WordingStatement {
  /** Each file placed, once, in the order of its first place. No file is part of the text. */
  readonly assetRefs: readonly AssetRef[];
  /** Each address the text writes, once, in the order it first writes it. */
  readonly externalLinkUrls: readonly ExternalUrl[];
  readonly wording: string;
}

/**
 * The exact wording of one revision as plain text, with each placed block revision where the revision places it. It is
 * a pure function of those stored revisions: it holds only what the Tenant wrote and the marks that keep lists, tables
 * and addresses readable, never a label or a translation. Subjects, SEO, attribution, claim origin, legal purpose and
 * files are statements about the text or beside it, and are not part of it.
 *
 * Unreadable when a placed block revision is not given, or places a block itself. Refused, with no text at all, above
 * 1,000,000 characters or when an entry would be missing from the text without a trace.
 */
export const publishedWording = (
  page: ContentDocument,
  blocksByVariantId: ReadonlyMap<string, ContentDocument>,
): Result.Result<WordingStatement, Refusal> => {
  const assets = new Map<string, AssetRef>();
  const urls = new Set<ExternalUrl>();
  const blockLines = blockLinesRecording(urls);
  let wording = '';
  for (const part of partsInOrder(page, blocksByVariantId)) {
    if (Result.isFailure(part)) {
      return Result.fail(part.failure);
    }
    const stated = part.success;
    if (!Predicate.isString(stated)) {
      if (isWithoutWords(stated)) {
        return Result.fail(new WordingNotStatable({ code: 'wording_entry_without_words' }));
      }
      if (stated.type === 'mediaPlacement') {
        assets.set(stated.assetRef.resourceId, stated.assetRef);
      }
    }
    let separator = wording === '' ? '' : '\n\n';
    for (const line of Predicate.isString(stated) ? [stated] : blockLines(stated)) {
      if (line === undefined || line === '') {
        continue;
      }
      // Counted before it is kept: nothing beyond the ceiling is built, and no later line is rendered.
      if (wording.length + separator.length + line.length > WORDING_MAX_LENGTH) {
        return Result.fail(new WordingNotStatable({ code: 'wording_too_large' }));
      }
      wording += `${separator}${line}`;
      separator = '\n';
    }
  }
  return Result.succeed({
    assetRefs: [...assets.values()],
    externalLinkUrls: [...urls],
    // Privacy takes trimmed wording; the title is trimmed already, so only the end can carry spaces.
    wording: wording.trimEnd(),
  });
};

export const exceedsNoticeWordingLimit = (wording: string): boolean => wording.length > NOTICE_WORDING_LIMIT;
