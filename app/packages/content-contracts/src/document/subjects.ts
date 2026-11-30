import { Match } from 'effect';

import { subjectKeyOf } from '../domain/subject.ts';
import type { ProductSubject } from '../domain/subject.ts';
import type { ComparisonColumn, ComparisonRow, ContentBlock } from './block.ts';
import type { Attribution, ContentDocument } from './document.ts';
import type { ContentLinkTarget } from './inline.ts';
import { blockOwnTargets, columnTargets, dataBlockIdOf, rowTargets, sourceTargets } from './traversal.ts';

/** A typed link to a product is as much a statement about it as a declared subject. */
const targetSubjects: (target: ContentLinkTarget) => readonly ProductSubject[] = Match.type<ContentLinkTarget>().pipe(
  Match.discriminatorsExhaustive('type')({
    content: () => [],
    external: () => [],
    product: ({ productRef }) => [productRef],
    productCategory: ({ productCategoryRef }) => [productCategoryRef],
    variant: ({ variantRef }) => [variantRef],
  }),
);

const unitSubjects = (
  declared: readonly ProductSubject[],
  targets: readonly ContentLinkTarget[],
): readonly ProductSubject[] => [
  ...new Map(
    [...declared, ...targets.flatMap(targetSubjects)].map((subject) => [subjectKeyOf(subject), subject]),
  ).values(),
];

/**
 * The products a consumer must be allowed to show before showing the block. Content reads them from typed positions
 * only, never from the words.
 */
export const blockSubjects = (block: ContentBlock): readonly ProductSubject[] =>
  unitSubjects(block.subjects ?? [], blockOwnTargets(block));

const declaredSubject = ({ subject }: { readonly subject?: ProductSubject }): readonly ProductSubject[] =>
  subject === undefined ? [] : [subject];

/** A table row can be withheld on its own, so its products are not the table's. */
export const tableRowSubjects = (row: ComparisonRow): readonly ProductSubject[] =>
  unitSubjects(declaredSubject(row), rowTargets(row));

/** So can a column, with its header and its cell in every row. */
export const tableColumnSubjects = (
  column: ComparisonColumn,
  rows: readonly ComparisonRow[],
): readonly ProductSubject[] => unitSubjects(declaredSubject(column), columnTargets(column.key, rows));

/** Every product of a block, those of its separable table rows and columns too. */
const wholeBlockSubjects = (block: ContentBlock): readonly ProductSubject[] =>
  block.type === 'comparisonTable'
    ? unitSubjects(
        [
          ...blockSubjects(block),
          ...block.rows.flatMap(tableRowSubjects),
          ...block.columns.flatMap((column) => tableColumnSubjects(column, block.rows)),
        ],
        [],
      )
    : blockSubjects(block);

/**
 * `blockSubjects` for a block read among the blocks of its revision. A placement naming a data block shows that data as
 * one image, which cannot be shown in part, so it is also about every product of that block.
 */
export const blockSubjectsIn = (blocks: readonly ContentBlock[]) => {
  const byId = new Map(blocks.map((block) => [block.blockId, block]));
  return (block: ContentBlock): readonly ProductSubject[] => {
    const dataBlockId = dataBlockIdOf(block);
    const data = dataBlockId === undefined ? undefined : byId.get(dataBlockId);
    return data === undefined
      ? blockSubjects(block)
      : unitSubjects([...blockSubjects(block), ...wholeBlockSubjects(data)], []);
  };
};

export const attributionSubjects = (attribution: Attribution | undefined): readonly ProductSubject[] =>
  unitSubjects(attribution?.subjects ?? [], (attribution?.sources ?? []).flatMap(sourceTargets));

/** A banner's title and link are one unit, so its title is also about every product a banner block is about. */
export const documentTitleSubjects = ({ blocks, titleSubjects = [] }: ContentDocument): readonly ProductSubject[] =>
  unitSubjects(
    [...titleSubjects, ...blocks.flatMap((block) => (block.type === 'banner' ? blockSubjects(block) : []))],
    [],
  );
