import {
  PUBLIC_CATEGORY_SEARCH_LIMIT,
  PublicCategorySearchRequestSchema,
} from '@app/catalog-selection-contracts/public-category-search';
import type { PublicCategorySearchResponse } from '@app/catalog-selection-contracts/public-category-search';
import { publicCategorySearchRoutine } from '@app/catalog-selection-contracts/public-category-search-routine';
import { CommerceSearchContentHitSchema } from '@app/commerce-search-contracts/domain/identity';
import type { CommerceSearchCategoryHit } from '@app/commerce-search-contracts/domain/identity';
import {
  PUBLISHED_CONTENT_SEARCH_LIMIT,
  PublishedContentSearchRequestSchema,
} from '@app/content-contracts/published-content-search';
import type { PublishedContentSearchResponse } from '@app/content-contracts/published-content-search';
import {
  publishedContentSearchArguments,
  publishedContentSearchRoutine,
} from '@app/content-contracts/published-content-search-routine';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { Effect, Match, Schema } from 'effect';

import type { DiscoveryGroupCallSet } from '../requirements/query-calls.ts';
import type { DiscoveryQueryBinding } from './discovery-pipeline.ts';
import type { OptionalGroupReaders } from './full-search.ts';
import { unavailableCoreQuery } from './order.ts';

type GroupCallContext = Pick<ReadRunContext<unknown, DiscoveryGroupCallSet, NoAccessQuestions>, 'call'>;

/** The owner's answer, or unavailable: a refusal or an outage never reads as an empty group. */
const answered = <Value>(outcome: CallOutcome<Value>) =>
  Match.value(outcome).pipe(
    Match.tag('Ok', ({ value }) => Effect.succeed(value)),
    Match.orElse(() => Effect.fail(unavailableCoreQuery())),
  );

export const categoryHits = ({ hits }: PublicCategorySearchResponse): readonly CommerceSearchCategoryHit[] =>
  hits.map(({ categoryRef, title }) => ({ identity: { categoryRef, kind: 'category' }, title }));

const decodeContentHits = Schema.decodeUnknownEffect(Schema.Array(CommerceSearchContentHitSchema));

/** Content's answer as Search hits; an answer Search cannot read is unavailable. */
export const contentHits = ({ hits }: PublishedContentSearchResponse) =>
  decodeContentHits(
    hits.map(({ contentRef, language, revisionId, title, useKey, variantId }) => ({
      identity: {
        contentRef,
        kind: 'content',
        language,
        pageUse: useKey,
        publicationRevision: revisionId,
        representationId: variantId,
      },
      title,
    })),
  ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(unavailableCoreQuery())));

/** Whether the effective policy matches the group's title; with it off the group has no text to match. */
const titleMatched = (binding: DiscoveryQueryBinding, kind: 'CATEGORY_TITLE' | 'CONTENT_TITLE') =>
  binding.configuration.options.fields.some(({ enabled, key }) => enabled && key.kind === kind);

/**
 * The Category and Content groups of Full Search and suggestions, read from their owners' public searches in the
 * admitted Guest's actual language with the effective word-prefix setting. Each owner matches its public title only;
 * policy validation refuses the description and text fields no owner matches. Each is one owner call made with no
 * transaction open, and none while the group's title is not matched.
 */
export const storefrontGroupReaders = (
  context: GroupCallContext,
): OptionalGroupReaders<ReturnType<typeof unavailableCoreQuery>, never> => ({
  categories: (intent, binding, limit) =>
    titleMatched(binding, 'CATEGORY_TITLE')
      ? context
          .call('categories', {
            limit: Math.min(limit, PUBLIC_CATEGORY_SEARCH_LIMIT),
            locale: binding.discovery.guest.languageTag,
            query: intent.query,
            wordPrefix: binding.configuration.options.wordPrefixEnabled,
          })
          .pipe(Effect.flatMap(answered), Effect.map(categoryHits))
      : Effect.succeed([]),
  content: (intent, binding, limit) =>
    titleMatched(binding, 'CONTENT_TITLE')
      ? context
          .call('content', {
            language: binding.discovery.guest.languageTag,
            limit: Math.min(limit, PUBLISHED_CONTENT_SEARCH_LIMIT),
            query: intent.query,
            wordPrefix: binding.configuration.options.wordPrefixEnabled,
          })
          .pipe(Effect.flatMap(answered), Effect.flatMap(contentHits))
      : Effect.succeed([]),
});

const decodeCategoryRequest = Schema.decodeUnknownEffect(PublicCategorySearchRequestSchema);
const decodeContentRequest = Schema.decodeUnknownEffect(PublishedContentSearchRequestSchema);

/**
 * The same two groups read through the owners' published SQL reads (`catalog.public_category_search`,
 * `content.published_content_search`) inside the caller's own scoped transaction: no owner call. Each request is
 * decoded with its owner's request schema, so the routine answers exactly what the owner read would.
 */
export const storefrontGroupRoutineReaders = (
  transaction: ScopedTransactionExecutor,
): OptionalGroupReaders<ReturnType<typeof unavailableCoreQuery>, never> => {
  const { tenantId } = transaction.scope;
  return {
    categories: (intent, binding, limit) =>
      titleMatched(binding, 'CATEGORY_TITLE')
        ? decodeCategoryRequest({
            limit: Math.min(limit, PUBLIC_CATEGORY_SEARCH_LIMIT),
            locale: binding.discovery.guest.languageTag,
            query: intent.query,
            wordPrefix: binding.configuration.options.wordPrefixEnabled,
          }).pipe(
            Effect.flatMap(({ limit: max, locale, query, wordPrefix }) =>
              transaction.invoke(publicCategorySearchRoutine, [locale, query, wordPrefix, max]),
            ),
            Effect.mapError(unavailableCoreQuery),
            Effect.map((rows) =>
              categoryHits({
                hits: rows.map(({ categoryId, title }) => ({
                  categoryRef: {
                    moduleId: 'commerce.catalog',
                    resourceId: categoryId,
                    resourceType: 'commerce.catalog.product-category',
                    tenantId,
                  },
                  title,
                })),
              }),
            ),
          )
        : Effect.succeed([]),
    content: (intent, binding, limit) =>
      titleMatched(binding, 'CONTENT_TITLE')
        ? decodeContentRequest({
            language: binding.discovery.guest.languageTag,
            limit: Math.min(limit, PUBLISHED_CONTENT_SEARCH_LIMIT),
            query: intent.query,
            wordPrefix: binding.configuration.options.wordPrefixEnabled,
          }).pipe(
            Effect.flatMap((request) =>
              transaction
                .invoke(publishedContentSearchRoutine, publishedContentSearchArguments(request))
                .pipe(Effect.map((rows) => ({ language: request.language, rows }))),
            ),
            Effect.mapError(unavailableCoreQuery),
            Effect.flatMap(({ language, rows }) =>
              contentHits({
                hits: rows.map(({ contentId, ...hit }) => ({
                  ...hit,
                  contentRef: {
                    moduleId: 'commerce.content',
                    resourceId: contentId,
                    resourceType: 'commerce.content.content',
                    tenantId,
                  },
                  language,
                })),
              }),
            ),
          )
        : Effect.succeed([]),
  };
};
