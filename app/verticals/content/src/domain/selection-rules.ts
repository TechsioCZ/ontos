import type { ContentScope } from '@app/content-contracts/scope';

import { scopeCovers } from './scope-rules.ts';

/**
 * Whether a variant may be selected for a use, language and target. It answers no more than that: the permission is
 * for the use, so a refusal says nothing about the variant.
 */
export const isSelectable = (
  variant: { readonly language: string; readonly scope: ContentScope; readonly subjectKey: string },
  selection: { readonly language: string; readonly subjectKey: string; readonly target: ContentScope },
): boolean =>
  variant.language === selection.language &&
  variant.subjectKey === selection.subjectKey &&
  scopeCovers(variant.scope, selection.target);
