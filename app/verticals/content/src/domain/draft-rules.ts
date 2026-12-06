import type { ContentKind } from '@app/content-contracts/content';
import type { ContentDocument } from '@app/content-contracts/document';
import { contentDocumentKindIssues } from '@app/content-contracts/document/kind-rules';
import { blockTargets, sourceTargets } from '@app/content-contracts/document/traversal';
import type { ContentScope } from '@app/content-contracts/scope';
import { Option } from 'effect';

import { scopeCovers } from './scope-rules.ts';

/** The first thing of a document its Content kind does not allow, as the code the refusal carries. */
export const kindIssueCode = (kind: ContentKind, document: ContentDocument) =>
  Option.map(Option.fromUndefinedOr(contentDocumentKindIssues(kind, document)[0]), (issue) =>
    issue.rule === 'legal' ? ('legal_not_allowed_for_kind' as const) : ('block_not_allowed_for_kind' as const),
  );

/** A banner, collection, named block or marketing copy is shown inside a page and has no page of its own. */
const KINDS_WITH_A_PAGE: ReadonlySet<string> = new Set<ContentKind>(['ARTICLE', 'LEGAL_PAGE', 'PAGE', 'SERVICE_PAGE']);

/** A content link leads a reader to a page, so only a Content of such a kind can be its target. */
export const isLinkableKind = (kind: string): boolean => KINDS_WITH_A_PAGE.has(kind);

/** The block variants a document places and the Contents it links, each once. */
export const documentReferences = ({ attribution, blocks }: ContentDocument) => ({
  blockVariantIds: [
    ...new Set(blocks.flatMap((block) => (block.type === 'blockReference' ? [block.blockVariantRef.resourceId] : []))),
  ],
  linkedContentIds: [
    ...new Set(
      [...blocks.flatMap(blockTargets), ...(attribution?.sources ?? []).flatMap(sourceTargets)].flatMap((target) =>
        target.type === 'content' ? [target.contentRef.resourceId] : [],
      ),
    ),
  ],
});

/** Only a named block of the same actual language, written for a scope that covers the page, can be placed. */
export const isPlaceableBlock = (
  block: { readonly kind: string; readonly language: string; readonly scope: ContentScope },
  page: { readonly language: string; readonly scope: ContentScope },
): boolean => block.kind === 'NAMED_BLOCK' && block.language === page.language && scopeCovers(block.scope, page.scope);
