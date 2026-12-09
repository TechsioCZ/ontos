import { Match } from 'effect';

import type { ComparisonRow, ContentBlock, ContentSource } from './block.ts';
import type { ContentLinkTarget, Spans } from './inline.ts';

const spanTargets = (spans: Spans | undefined): readonly ContentLinkTarget[] =>
  (spans ?? []).flatMap((span) => (span.type === 'link' ? [span.link.target] : []));

/** The block of the revision whose data a placement shows; no other block names one. */
export const dataBlockIdOf = (block: ContentBlock): string | undefined =>
  block.type === 'mediaPlacement' ? block.dataBlockId : undefined;

export const sourceTargets = (source: ContentSource | undefined): readonly ContentLinkTarget[] =>
  source?.link === undefined ? [] : [source.link.target];

export const rowTargets = (row: ComparisonRow): readonly ContentLinkTarget[] =>
  Object.values(row.cells).flatMap(spanTargets);

export const columnTargets = (key: string, rows: readonly ComparisonRow[]): readonly ContentLinkTarget[] =>
  rows.flatMap((row) => spanTargets(row.cells[key]));

/** The targets of the block as a unit: everything but its table cells, which belong to their rows and columns. */
export const blockOwnTargets: (block: ContentBlock) => readonly ContentLinkTarget[] = Match.type<ContentBlock>().pipe(
  Match.discriminatorsExhaustive('type')({
    banner: ({ link, text }) => [...(link === undefined ? [] : [link.target]), ...spanTargets(text)],
    blockReference: () => [],
    bulletList: ({ items }) => items.flatMap(spanTargets),
    collectionItem: ({ target, text }) => [target, ...spanTargets(text)],
    comparisonTable: ({ caption }) => spanTargets(caption),
    heading: () => [],
    marketing: ({ sellingArgument, topicalText }) => [...spanTargets(sellingArgument), ...spanTargets(topicalText)],
    mediaPlacement: ({ caption, summary, transcript }) => [
      ...spanTargets(caption),
      ...spanTargets(summary),
      ...spanTargets(transcript),
    ],
    paragraph: ({ spans }) => spanTargets(spans),
    procedure: ({ steps }) => steps.flatMap((step) => spanTargets(step.spans)),
    questionAnswer: ({ answer }) => spanTargets(answer),
    testResult: ({ findings, source }) => [...spanTargets(findings), ...sourceTargets(source)],
  }),
);

export const blockTargets = (block: ContentBlock): readonly ContentLinkTarget[] =>
  block.type === 'comparisonTable'
    ? [...blockOwnTargets(block), ...block.rows.flatMap(rowTargets)]
    : blockOwnTargets(block);
