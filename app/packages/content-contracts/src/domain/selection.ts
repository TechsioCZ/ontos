import { Schema } from 'effect';

import type { ContentLanguage } from './language.ts';
import type { ContentScope } from './scope.ts';
import type { ContentUse } from './use.ts';

/** What the Tenant determined for a use. `UNSET` records a removed determination, so history continues. */
export const SelectionChoiceSchema = Schema.Literals(['VARIANT', 'NONE', 'UNSET']);
export type SelectionChoice = typeof SelectionChoiceSchema.Type;

export interface SelectionKey {
  readonly language: ContentLanguage;
  readonly target: ContentScope;
  readonly use: ContentUse;
}

/**
 * The record key a selection permission targets. No part can hold the delimiter and the number of parts is fixed, so
 * two selections never share a key. The Tenant is the access scope's own.
 */
export const selectionScopeKey = ({ language, target, use }: SelectionKey): string =>
  [
    use.useKey,
    use.subject?.resourceType ?? '',
    use.subject?.resourceId ?? '',
    language,
    target.kind,
    target.kind === 'TENANT' ? '' : target.channel,
    target.kind === 'STOREFRONT' ? target.storefrontAppId : '',
  ].join('|');
