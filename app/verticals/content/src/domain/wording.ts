import type { ContentDocument } from '@app/content-contracts/document';
import type { ContentLink, Spans } from '@app/content-contracts/document/inline';
import { Match, Option } from 'effect';

/** The longest wording a Privacy Notice Version holds. Longer wording needs an Evidence Artifact on Privacy's side. */
const NOTICE_WORDING_LIMIT = 100_000;

type Block = ContentDocument['blocks'][number];
type Table = Extract<Block, { readonly type: 'comparisonTable' }>;

/** Only an external link has an address; a link to a record of Content or Catalog reads as its words. */
const linkWording = ({ target, text }: ContentLink): string =>
  target.type === 'external' ? `${text} <${target.url}>` : text;

const spansWording = (spans: Spans): string =>
  spans.map((span) => (span.type === 'text' ? span.text : linkWording(span.link))).join('');

const optionalSpans = (spans: Spans | undefined) => (spans === undefined ? undefined : spansWording(spans));

const lines = (...parts: readonly (string | undefined)[]): string =>
  parts.filter((part) => part !== undefined && part !== '').join('\n');

const withUnit = (text: string, unit: string | undefined) => (unit === undefined ? text : `${text} (${unit})`);

/** Row by row, every cell under its column header and unit. Columns give the order: stored cells have none. */
const tableWording = ({ caption, columns, rows }: Table) =>
  lines(
    optionalSpans(caption),
    ...rows.flatMap((row) => [
      withUnit(row.label, row.unit),
      ...columns.map((column) => {
        const cell = row.cells[column.key];
        const header = `${withUnit(column.header, column.unit)}:`;
        return cell === undefined ? header : `${header} ${spansWording(cell)}`;
      }),
    ]),
  );

type PlacedBlock = Exclude<Block, { readonly type: 'blockReference' }>;

const blockWording: (block: PlacedBlock) => string = Match.type<PlacedBlock>().pipe(
  Match.discriminatorsExhaustive('type')({
    banner: ({ headline, link, text }) =>
      lines(headline, optionalSpans(text), link === undefined ? undefined : linkWording(link)),
    bulletList: ({ items }) => items.map((item) => `- ${spansWording(item)}`).join('\n'),
    collectionItem: ({ label, target, text }) =>
      lines(
        [label, target.type === 'external' ? `<${target.url}>` : undefined]
          .filter((part) => part !== undefined)
          .join(' '),
        optionalSpans(text),
      ),
    comparisonTable: tableWording,
    heading: ({ text }) => text,
    marketing: ({ headline, sellingArgument, topicalText }) =>
      lines(headline, optionalSpans(sellingArgument), optionalSpans(topicalText)),
    mediaPlacement: ({ alt, caption, summary, transcript }) =>
      lines(alt, optionalSpans(caption), optionalSpans(summary), optionalSpans(transcript)),
    paragraph: ({ spans }) => spansWording(spans),
    procedure: ({ steps }) => steps.map((step, index) => `${index + 1}. ${spansWording(step.spans)}`).join('\n'),
    questionAnswer: ({ answer, otherPhrasings = [], question }) =>
      lines(question, ...otherPhrasings, spansWording(answer)),
    testResult: ({ conditions, findings, method, source, testedOn }) =>
      lines(
        spansWording(findings),
        method,
        conditions,
        testedOn,
        source?.text,
        source?.link === undefined ? undefined : linkWording(source.link),
      ),
  }),
);

/** The block variants a revision places, each once, in the order of its first place. */
export const referencedBlockVariantIds = ({ blocks }: ContentDocument): readonly string[] => [
  ...new Set(blocks.flatMap((block) => (block.type === 'blockReference' ? [block.blockVariantRef.resourceId] : []))),
];

/** The title and each part of one revision; none when a part cannot be stated. */
const parts = (
  { blocks, title }: ContentDocument,
  placed: (variantId: string) => Option.Option<readonly string[]>,
): Option.Option<readonly string[]> =>
  Option.map(
    Option.all(
      blocks.map((block) =>
        block.type === 'blockReference' ? placed(block.blockVariantRef.resourceId) : Option.some([blockWording(block)]),
      ),
    ),
    (stated) => [title, ...stated.flat()],
  );

/**
 * The exact wording of one revision as plain text, with each placed block revision where the revision places it. It is
 * a pure function of those stored revisions: it holds only what the Tenant wrote and the marks that keep lists, tables
 * and addresses readable, never a label or a translation. Subjects, SEO, attribution, claim origin, legal purpose and
 * files are statements about the text or beside it, and are not part of it.
 *
 * None when a placed block revision is not given, or places a block itself.
 */
export const publishedWordingText = (
  page: ContentDocument,
  blocksByVariantId: ReadonlyMap<string, ContentDocument>,
): Option.Option<string> =>
  Option.map(
    parts(page, (variantId) =>
      Option.flatMap(Option.fromUndefinedOr(blocksByVariantId.get(variantId)), (block) =>
        parts(block, () => Option.none()),
      ),
    ),
    // Privacy takes trimmed wording; the title is trimmed already, so only the end can carry spaces.
    (stated) =>
      stated
        .filter((part) => part !== '')
        .join('\n\n')
        .trimEnd(),
  );

export const exceedsNoticeWordingLimit = (wording: string): boolean => wording.length > NOTICE_WORDING_LIMIT;
