import { defineScopedRoutine } from '@app/core-runtime';
import { tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import { Schema } from 'effect';

import { ContentIdSchema } from './domain/identity.ts';
import { ContentLanguageSchema } from './domain/language.ts';
import { boundedText } from './domain/text.ts';
import { UseKeySchema } from './domain/use.ts';

/** Most pages one answer names: the largest Full Search page a storefront asks for. */
export const PUBLISHED_CONTENT_SEARCH_LIMIT = 24;

/**
 * Published pages a storefront visitor may find by a typed query in one actual language. The query is matched by
 * folded tokens against the published title; with `wordPrefix` a query token may be a prefix of a title token, as the
 * storefront's word-prefix matching allows. Only the Tenant context is read. Decode a question with it before running
 * the routine.
 */
export const PublishedContentSearchRequestSchema = Schema.Struct({
  language: ContentLanguageSchema,
  limit: Schema.Int.check(Schema.isBetween({ maximum: PUBLISHED_CONTENT_SEARCH_LIMIT, minimum: 1 })),
  query: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  wordPrefix: Schema.Boolean,
});
type PublishedContentSearchRequest = typeof PublishedContentSearchRequestSchema.Type;

/**
 * Content's owner-published SQL read `content.published_content_search`, run by the caller inside its own scoped
 * transaction (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions"). Pass the arguments
 * `publishedContentSearchArguments` derives from a decoded request. Rows are best first: a use without a Product
 * subject that the Tenant determined in the language to show a page (`PAGE`, `ARTICLE`, `SERVICE_PAGE` or `LEGAL_PAGE`)
 * whose variant is published now; `revisionId` is that Current revision and `title` its published title. A page
 * selected for several uses is one row per use.
 */
export const publishedContentSearchRoutine = defineScopedRoutine({
  name: 'published_content_search',
  ownerModuleKey: 'commerce.content',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text[]' },
    { source: 'input', type: 'boolean' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({
    contentId: ContentIdSchema,
    revisionId: ContentIdSchema,
    title: boundedText(300),
    useKey: UseKeySchema,
    variantId: ContentIdSchema,
  }),
  routineKey: 'commerce.content.published-content-search',
  schema: 'content',
});

/** The routine's arguments: the query as Core's folded lexical tokens, in query order. */
export const publishedContentSearchArguments = ({
  language,
  limit,
  query,
  wordPrefix,
}: PublishedContentSearchRequest) =>
  [language, tokenizeLexicalText(query).map(({ normalized }) => normalized), wordPrefix, limit] as const;
