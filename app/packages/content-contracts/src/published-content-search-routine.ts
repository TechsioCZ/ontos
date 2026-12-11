import { defineScopedRoutine } from '@app/core-runtime';
import { tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import { Schema } from 'effect';

import type { PublishedContentSearchRequest } from './apis/published-content-search.ts';
import { ContentIdSchema } from './domain/identity.ts';
import { boundedText } from './domain/text.ts';
import { UseKeySchema } from './domain/use.ts';

/**
 * Content's owner-published SQL read `content.published_content_search`: the published page search of
 * `published-content-search`, run by the caller inside its own scoped transaction. Pass the arguments
 * `publishedContentSearchArguments` derives from a request. Rows are best first and name the published pages the
 * Tenant determined in the language, one per use; `revisionId` is the Current revision and `title` its published title.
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
