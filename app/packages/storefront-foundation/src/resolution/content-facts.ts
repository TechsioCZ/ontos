import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import type { ContentRef } from '@app/content-contracts/resources/content';
import type { ContentScope } from '@app/content-contracts/scope';
import type { ContentUse } from '@app/content-contracts/use';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { OwnerFactsError, OwnerRefusal } from './owner-answer.ts';
import type { OwnerReadRequest } from './owner-read-request.ts';

export interface ContentFactsQuery extends OwnerReadRequest {
  /** The one text a page is for. Absent for a configured use, where the owner's own selection answers. */
  readonly contentRef?: ContentRef;
  readonly pageUse: ContentUse;
  readonly scope: ContentScope;
}

/**
 * What the owner answers for a Content read. A disclosing answer states the scope it was read from, because the text
 * carries none: an answer is taken only from the scope asked, so another scope's text, the Tenant's included, never
 * stands in for it and a mistaken adapter is found out instead of trusted.
 */
export type ContentFactsAnswer =
  | OwnerRefusal
  | {
      readonly facts: StorefrontContent;
      readonly outcome: 'DISCLOSED';
      /** The exact Content Scope the owner read the text from, never the one that was asked for by default. */
      readonly servedScope: ContentScope;
    };

export interface ContentFactsService {
  readonly read: (query: ContentFactsQuery) => Effect.Effect<ContentFactsAnswer, OwnerFactsError>;
}

/**
 * The published text of one use in the language and scope asked; no other variant or language stands in. The adapter
 * reads only the subjects D24 can answer (no subject and a Product, see `STOREFRONT_SUPPORTED_CONTENT_SUBJECTS`) and is
 * asked for no other.
 */
export class ContentFacts extends Context.Service<ContentFacts, ContentFactsService>()(
  '@app/storefront-foundation/resolution/content-facts/ContentFacts',
) {}
