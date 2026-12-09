import type { ContentKind } from '../domain/content.ts';
import type { ContentBlockType } from './block.ts';
import type { ContentDocument } from './document.ts';

const SHARED_WITH_OWN_BLOCK: readonly ContentBlockType[] = ['bulletList', 'heading', 'mediaPlacement', 'paragraph'];
/** The three kinds built from one block of their own, and all each may hold. */
const OWN_BLOCK_KINDS = new Map<ContentKind, readonly ContentBlockType[]>([
  ['BANNER', ['banner', ...SHARED_WITH_OWN_BLOCK]],
  ['COLLECTION', ['collectionItem', ...SHARED_WITH_OWN_BLOCK]],
  // Marketing copy also states the Tenant's own tests, comparisons and questions about its product.
  ['MARKETING_COPY', ['marketing', ...SHARED_WITH_OWN_BLOCK, 'comparisonTable', 'questionAnswer', 'testResult']],
]);
const KIND_BOUND_BLOCKS: ReadonlySet<ContentBlockType> = new Set(['banner', 'collectionItem', 'marketing']);

const allowsBlock = (kind: ContentKind, type: ContentBlockType): boolean =>
  OWN_BLOCK_KINDS.get(kind)?.includes(type) ??
  // A named block never places another one, so a text cannot nest without end.
  (!KIND_BOUND_BLOCKS.has(type) && !(kind === 'NAMED_BLOCK' && type === 'blockReference'));

export type DocumentKindIssue = { readonly blockId: string; readonly rule: 'block' } | { readonly rule: 'legal' };

/** What of a well-formed document its Content kind does not allow. Judged when a revision is saved. */
export const contentDocumentKindIssues = (
  kind: ContentKind,
  { blocks, legal }: ContentDocument,
): readonly DocumentKindIssue[] => [
  ...(legal === undefined || kind === 'LEGAL_PAGE' || kind === 'SERVICE_PAGE' ? [] : [{ rule: 'legal' as const }]),
  ...blocks.flatMap(({ blockId, type }) => (allowsBlock(kind, type) ? [] : [{ blockId, rule: 'block' as const }])),
];
