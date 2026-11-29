import type { ContentScope } from '@app/content-contracts/scope';

import type { ContentSelectionRejected } from '../../shared/content-errors.ts';
import { scopeCovers } from './scope-rules.ts';

/** The refusals of the rules, of those the selection error names. */
export type SelectionRuleIssue = Exclude<(typeof ContentSelectionRejected.Type)['code'], 'storefront_not_eligible'>;

/** Why a variant cannot be selected for a use, language and target. */
export const selectionRuleIssue = (
  variant: { readonly language: string; readonly scope: ContentScope; readonly subjectKey: string },
  selection: { readonly language: string; readonly subjectKey: string; readonly target: ContentScope },
): SelectionRuleIssue | undefined => {
  if (variant.language !== selection.language) {
    return 'variant_language_differs';
  }
  if (variant.subjectKey !== selection.subjectKey) {
    return 'variant_subject_differs';
  }
  return scopeCovers(variant.scope, selection.target) ? undefined : 'variant_scope_not_covering';
};
