import {
  PUBLIC_CATEGORY_SEARCH_LIMIT,
  PublicCategorySearchRequestSchema,
  publicCategorySearchRoutine,
} from '@app/catalog-selection-contracts/public-category-search-routine';
import {
  CommerceSearchCategoryHitSchema,
  CommerceSearchContentHitSchema,
} from '@app/commerce-search-contracts/domain/identity';
import {
  PUBLISHED_CONTENT_SEARCH_LIMIT,
  PublishedContentSearchRequestSchema,
  publishedContentSearchArguments,
  publishedContentSearchRoutine,
} from '@app/content-contracts/published-content-search-routine';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import { Context, Effect, Option, Schema } from 'effect';

import type { DiscoveryQueryBinding } from './discovery-pipeline.ts';
import type { OptionalGroupReaders } from './full-search.ts';
import { matchGroupCandidates, planGroupMatch } from './group-match.ts';
import type { GroupMatchPlan, MatchedGroup } from './group-match.ts';
import { planLexical } from './lexical-plan.ts';
import type { LexicalTerms } from './lexical-plan.ts';
import { unavailableCoreQuery } from './order.ts';

/** An owner's rows as Search hits; rows Search cannot read are unavailable, never an empty group. */
const decodeCategoryHits = Schema.decodeUnknownEffect(Schema.Array(CommerceSearchCategoryHitSchema));
const decodeContentHits = Schema.decodeUnknownEffect(Schema.Array(CommerceSearchContentHitSchema));

const decodeCategoryRequest = Schema.decodeUnknownEffect(PublicCategorySearchRequestSchema);
const decodeContentRequest = Schema.decodeUnknownEffect(PublishedContentSearchRequestSchema);

/** What one optional group asks: the admitted Guest's language, the group's limit and how its rows are matched. */
interface GroupQuestion {
  readonly languageTag: string;
  readonly limit: number;
  readonly plan: GroupMatchPlan;
}

/**
 * The same two groups read through the owners' published SQL reads (`catalog.public_category_search`,
 * `content.published_content_search`) inside the caller's own scoped transaction: no owner call. Each owner hands over
 * only what the shopper may see in the language (its question is decoded with the owner's request schema first, so the
 * routine answers exactly what the owner read would); Search matches the query against those rows with Core's lexical
 * matching under the group's plan and keeps the best `limit`.
 */
export const storefrontGroupRoutineReads = (transaction: Pick<ScopedTransactionExecutor, 'invoke' | 'scope'>) => {
  const { tenantId } = transaction.scope;
  return {
    categories: ({ languageTag, limit, plan }: GroupQuestion) =>
      decodeCategoryRequest({ locale: languageTag }).pipe(
        Effect.flatMap((request) => transaction.invoke(publicCategorySearchRoutine, [request.locale])),
        Effect.flatMap((rows) =>
          matchGroupCandidates(
            plan,
            rows.map((row) => ({
              identity: row.categoryId,
              revision: row.categoryId,
              row,
              texts: [],
              title: row.title,
            })),
            Math.min(limit, PUBLIC_CATEGORY_SEARCH_LIMIT),
          ),
        ),
        Effect.mapError(unavailableCoreQuery),
        Effect.flatMap((rows) =>
          decodeCategoryHits(
            rows.map(({ categoryId, title }) => ({
              identity: {
                categoryRef: {
                  moduleId: 'commerce.catalog',
                  resourceId: categoryId,
                  resourceType: 'commerce.catalog.product-category',
                  tenantId,
                },
                kind: 'category',
              },
              title,
            })),
          ).pipe(Effect.mapError(unavailableCoreQuery)),
        ),
      ),
    content: ({ languageTag, limit, plan }: GroupQuestion) =>
      decodeContentRequest({ language: languageTag }).pipe(
        Effect.flatMap((request) =>
          transaction
            .invoke(publishedContentSearchRoutine, publishedContentSearchArguments(request))
            .pipe(Effect.map((rows) => ({ language: request.language, rows }))),
        ),
        Effect.flatMap(({ language, rows }) =>
          matchGroupCandidates(
            plan,
            rows.map((row) => ({
              identity: `${row.contentId}|${row.useKey}`,
              revision: row.revisionId,
              row,
              texts: row.summaries,
              title: row.title,
            })),
            Math.min(limit, PUBLISHED_CONTENT_SEARCH_LIMIT),
          ).pipe(Effect.map((matched) => ({ language, rows: matched }))),
        ),
        Effect.mapError(unavailableCoreQuery),
        Effect.flatMap(({ language, rows }) =>
          decodeContentHits(
            rows.map(({ contentId, revisionId, title, useKey, variantId }) => ({
              identity: {
                contentRef: {
                  moduleId: 'commerce.content',
                  resourceId: contentId,
                  resourceType: 'commerce.content.content',
                  tenantId,
                },
                kind: 'content',
                language,
                pageUse: useKey,
                publicationRevision: revisionId,
                publicationScope: 'TENANT',
                representationId: variantId,
              },
              title,
            })),
          ).pipe(Effect.mapError(unavailableCoreQuery)),
        ),
      ),
  };
};

/** The owners' group routine reads over one Search transaction. */
export type GroupRoutineReads = ReturnType<typeof storefrontGroupRoutineReads>;

/** Group reads that cannot run: a Search transaction without the owners' routine reads. */
const unavailableGroupReads: GroupRoutineReads = {
  categories: () => Effect.fail(unavailableCoreQuery()),
  content: () => Effect.fail(unavailableCoreQuery()),
};

/**
 * The owners' routine reads of the Search transaction the group reads currently run in: the storefront fast path's
 * fence transaction. Outside one, each group read opens its own Search transaction (never beside an owner call).
 */
const StorefrontGroupTransaction = Context.Reference<Option.Option<GroupRoutineReads>>(
  '@app/commerce-search/query/group-readers/StorefrontGroupTransaction',
  { defaultValue: Option.none },
);

/** Runs `groups` with the routine reads of one open Search transaction's services. */
export const inGroupTransaction = <A, E, R>(
  groups: Effect.Effect<A, E, R>,
  services: { readonly groups?: GroupRoutineReads | undefined },
) =>
  groups.pipe(
    Effect.updateService(StorefrontGroupTransaction, () => Option.some(services.groups ?? unavailableGroupReads)),
  );

/**
 * How `group` matches the admitted Guest's query: the Product query's own lexical plan (the active configuration and
 * Lexicon, the scope's analyzer and protected identity terms) under the group's enabled fields. None when no word of the
 * query can match text or the group matches no field: nothing is read then.
 */
const groupPlan = Effect.fn('CommerceSearch.groupPlan')(function* groupPlan(
  group: MatchedGroup,
  intent: { readonly query: string },
  { configuration }: DiscoveryQueryBinding,
  terms: LexicalTerms,
) {
  const lexical = yield* planLexical(
    intent.query,
    { ...configuration, protectedIdentityTerms: terms.protectedIdentityTerms },
    terms.analyzer,
  );
  return lexical.kind === 'lexical'
    ? yield* planGroupMatch(group, lexical, configuration.options)
    : Option.none<GroupMatchPlan>();
}, Effect.mapError(unavailableCoreQuery));

const languageTagOf = (binding: DiscoveryQueryBinding) => binding.discovery.guest.languageTag;

/**
 * The Category and Content groups of Full Search and suggestions, read through the owners' published SQL reads in the
 * admitted Guest's actual language: no owner call. Catalog hands over its public Category labels, Content its
 * published titles and summaries; Search matches them exactly as it matches Products (direct and word prefix, Czech
 * word forms with the installed dictionary, active Lexicon synonyms and typos, each as the effective configuration and
 * the field allow) and ranks them by the configured tier order. Nothing is read while the group matches no field.
 */
export const storefrontGroupReaders = (context: {
  readonly transaction: TransactionCapability<{ readonly groups?: GroupRoutineReads | undefined }>;
}): OptionalGroupReaders<ReturnType<typeof unavailableCoreQuery>, never> => {
  const read = <Hit>(
    question: (reads: GroupRoutineReads) => Effect.Effect<readonly Hit[], ReturnType<typeof unavailableCoreQuery>>,
  ) =>
    StorefrontGroupTransaction.pipe(
      Effect.flatMap((open) =>
        Option.match(open, {
          onNone: () =>
            context
              .transaction((services) => question(services.groups ?? unavailableGroupReads))
              .pipe(Effect.mapError(unavailableCoreQuery)),
          onSome: question,
        }),
      ),
    );
  return {
    categories: (intent, binding, limit, terms) =>
      groupPlan('CATEGORIES', intent, binding, terms).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed([]),
            onSome: (plan) => read((reads) => reads.categories({ languageTag: languageTagOf(binding), limit, plan })),
          }),
        ),
      ),
    content: (intent, binding, limit, terms) =>
      groupPlan('CONTENT', intent, binding, terms).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed([]),
            onSome: (plan) => read((reads) => reads.content({ languageTag: languageTagOf(binding), limit, plan })),
          }),
        ),
      ),
  };
};
