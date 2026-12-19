import type { ContentDocument } from '@app/content-contracts/document';
import {
  attributionSubjects,
  blockSubjects,
  tableColumnSubjects,
  tableRowSubjects,
} from '@app/content-contracts/document/subjects';
import { blockTargets, sourceTargets } from '@app/content-contracts/document/traversal';
import { subjectKeyOf } from '@app/content-contracts/subject';
import type { ProductSubject } from '@app/content-contracts/subject';
import { Match } from 'effect';

type Block = ContentDocument['blocks'][number];
type LinkTarget = ReturnType<typeof blockTargets>[number];

const productBindings = (subjects: readonly ProductSubject[] | undefined) =>
  (subjects ?? []).map((subject) => `product|${subjectKeyOf(subject)}`);

/** A product link is already a product of its unit, so only the other targets add a reference of their own. */
const linkBindings: (target: LinkTarget) => readonly string[] = Match.type<LinkTarget>().pipe(
  Match.discriminatorsExhaustive('type')({
    content: ({ contentRef, useKey }) => [`content|${contentRef.resourceId}|${useKey}`],
    external: ({ url }) => [`external|${url}`],
    product: () => [],
    productCategory: () => [],
    variant: () => [],
  }),
);

const placedBindings = (block: Block): readonly string[] => {
  if (block.type === 'mediaPlacement') {
    return [`asset|${block.assetRef.resourceId}`];
  }
  if (block.type === 'blockReference') {
    return [`block|${block.blockVariantRef.resourceId}`];
  }
  return block.type === 'comparisonTable'
    ? productBindings([
        ...block.rows.flatMap(tableRowSubjects),
        ...block.columns.flatMap((column) => tableColumnSubjects(column, block.rows)),
      ])
    : [];
};

const blockBindings = (block: Block) => [
  ...productBindings(blockSubjects(block)),
  ...blockTargets(block).flatMap(linkBindings),
  ...placedBindings(block),
];

/**
 * The assets, products, links and named blocks a revision's public text references, from typed positions only. The
 * Content's own subject, as its stored key, is one of them.
 */
export const documentBindings = (
  { attribution, blocks, coverImage, ogImage, seo, titleSubjects }: ContentDocument,
  contentSubjectKey: string,
): ReadonlySet<string> =>
  new Set([
    ...[coverImage, ogImage].flatMap((image) => (image === undefined ? [] : [`asset|${image.assetRef.resourceId}`])),
    ...(contentSubjectKey === '' ? [] : [`product|${contentSubjectKey}`]),
    ...productBindings(titleSubjects),
    ...blocks.flatMap(blockBindings),
    ...(seo?.entries ?? []).flatMap((entry) => productBindings(entry.subjects)),
    ...productBindings(seo?.publisher?.subjects),
    ...productBindings(attributionSubjects(attribution)),
    ...(attribution?.sources ?? []).flatMap((source) => sourceTargets(source).flatMap(linkBindings)),
  ]);

export const changesReferences = (before: ReadonlySet<string>, after: ReadonlySet<string>): boolean =>
  before.size !== after.size || [...before].some((binding) => !after.has(binding));
