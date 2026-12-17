import { defineScopedRoutine } from '@app/core-runtime';
import { Schema } from 'effect';

import { ContentIdSchema } from './domain/identity.ts';
import { ContentLanguageSchema } from './domain/language.ts';
import { boundedText } from './domain/text.ts';
import { UseKeySchema } from './domain/use.ts';

/** Most pages one Search answer names: the largest Full Search page a storefront asks for. */
export const PUBLISHED_CONTENT_SEARCH_LIMIT = 24;

/**
 * The published pages a storefront visitor may find in one actual language. Content decides only which pages and which
 * of their texts are public; Search matches the typed query against them with Core's lexical matching (the
 * storefront's word prefix, typo, synonym and Czech word-form settings). Only the Tenant context is read. Decode a
 * question with it before running the routine.
 */
export const PublishedContentSearchRequestSchema = Schema.Struct({
  language: ContentLanguageSchema,
});
type PublishedContentSearchRequest = typeof PublishedContentSearchRequestSchema.Type;

/**
 * Content's owner-published SQL read `content.published_content_search`, run by the caller inside its own scoped
 * transaction (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions"). Pass the arguments
 * `publishedContentSearchArguments` derives from a decoded request. Rows, by page and use: a use without a Product
 * subject that the Tenant determined in the language to show a page (`PAGE`, `ARTICLE`, `SERVICE_PAGE` or `LEGAL_PAGE`)
 * whose variant is published now; `revisionId` is that Current revision, `title` its published title and `summaries`
 * the summary and description its author wrote for search and sharing (`seo` entries `summary` and `description`, in
 * document order), which every public reader of the revision also receives. A draft, a withdrawn or never published
 * variant, another language and the revision's editorial notes are never handed over. A page selected for several uses
 * is one row per use.
 */
export const publishedContentSearchRoutine = defineScopedRoutine({
  name: 'published_content_search',
  ownerModuleKey: 'commerce.content',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: Schema.Struct({
    contentId: ContentIdSchema,
    revisionId: ContentIdSchema,
    summaries: Schema.Array(boundedText(1000)).check(Schema.isMaxLength(20)),
    title: boundedText(300),
    useKey: UseKeySchema,
    variantId: ContentIdSchema,
  }),
  routineKey: 'commerce.content.published-content-search',
  schema: 'content',
});

/** The routine's arguments after the verified Tenant. */
export const publishedContentSearchArguments = ({ language }: PublishedContentSearchRequest) => [language] as const;
