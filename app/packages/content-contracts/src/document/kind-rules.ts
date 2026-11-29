import type { ContentKind } from '../domain/content.ts';
import type { ContentBlockType } from './block.ts';
import type { ContentDocument } from './document.ts';

/** The three kinds built from one block of their own. */
const OWN_BLOCK = new Map<ContentKind, ContentBlockType>([
  ['BANNER', 'banner'],
  ['COLLECTION', 'collectionItem'],
  ['MARKETING_COPY', 'marketing'],
]);
const KIND_BOUND_BLOCKS: ReadonlySet<ContentBlockType> = new Set(OWN_BLOCK.values());
const SHARED_WITH_OWN_BLOCK: ReadonlySet<ContentBlockType> = new Set([
  'bulletList',
  'heading',
  'mediaPlacement',
  'paragraph',
]);

const allowsBlock = (kind: ContentKind, type: ContentBlockType): boolean => {
  const own = OWN_BLOCK.get(kind);
  if (own !== undefined) {
    return type === own || SHARED_WITH_OWN_BLOCK.has(type);
  }
  // A named block never places another one, so a text cannot nest without end.
  return !KIND_BOUND_BLOCKS.has(type) && !(kind === 'NAMED_BLOCK' && type === 'blockReference');
};

export type DocumentKindIssue = { readonly blockId: string; readonly rule: 'block' } | { readonly rule: 'legal' };

/** What of a well-formed document its Content kind does not allow. Judged when a revision is saved. */
export const contentDocumentKindIssues = (
  kind: ContentKind,
  { blocks, legal }: ContentDocument,
): readonly DocumentKindIssue[] => [
  ...(legal === undefined || kind === 'LEGAL_PAGE' || kind === 'SERVICE_PAGE' ? [] : [{ rule: 'legal' as const }]),
  ...blocks.flatMap(({ blockId, type }) => (allowsBlock(kind, type) ? [] : [{ blockId, rule: 'block' as const }])),
];
