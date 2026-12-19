/**
 * The Category and Content groups of Full Search and suggestions: their pages are planned from the Core group units
 * the slice points at and presented as hits, then released only through the owners' one keyed check statement of the
 * fence or recheck transaction. An asked group without a serving pointer or a hit the owner does not confirm is
 * unavailable or dropped; there is no other read.
 */

import { PublicCategoryHitsRowSchema } from '@app/catalog-selection-contracts/public-category-documents';
import {
  CommerceSearchCategoryHitSchema,
  CommerceSearchContentHitSchema,
} from '@app/commerce-search-contracts/domain/identity';
import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import { PublishedPageHitsRowSchema } from '@app/content-contracts/published-search-documents';
import type { CoreSearchProjectionHit, CoreSearchProjectionRegistration } from '@app/core-runtime';
import type {
  CoreSearchStructuredGroupPage,
  CoreSearchStructuredGroupPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { DateTime, Duration, Effect, Option, Schema } from 'effect';

import { lexicalTierOrder } from '../configuration/policy/schema.ts';
import type { SearchOptions } from '../configuration/policy/schema.ts';
import { GROUP_CATCH_UP_BOUND } from '../projection/groups/catch-up.ts';
import {
  CATEGORY_GROUP_MODULE,
  CATEGORY_GROUP_RESOURCE_TYPE,
  CONTENT_GROUP_MODULE,
  CONTENT_GROUP_RESOURCE_TYPE,
} from '../projection/groups/documents.ts';
import { groupRegistration } from '../projection/groups/units.ts';
import type { DiscoveryGroupKind } from '../projection/groups/units.ts';
import type { LexicalPlan } from './lexical-plan.ts';
import { noteGuestRefusal } from './guest-timing.ts';
import { refuseCoreQuery, unavailableCoreQuery } from './order.ts';
import type { QueryUnavailable } from './outcome.ts';
import type { DiscoveryGroupPointer, DiscoveryGroupPointers, DiscoveryGuest } from './slice-directory.ts';

/* Group pages read from the group units the slice points at (#1639 #1640 #1769) ------------------ */

/** The limit of each group the request reads; a group missing from the ask is not read. */
export type DiscoveryGroupAsk = Readonly<Partial<Record<DiscoveryGroupKind, number>>>;

/** One asked group's page request and the serving unit the slice points at. */
export interface GroupPagePlan {
  readonly asked: readonly {
    readonly group: DiscoveryGroupKind;
    readonly limit: number;
    readonly pointer: DiscoveryGroupPointer;
  }[];
  readonly registrations: readonly CoreSearchProjectionRegistration[];
  readonly requests: readonly CoreSearchStructuredGroupPageRequestInput[];
}

const groupAskOrder: readonly DiscoveryGroupKind[] = ['CATEGORIES', 'CONTENT'];
const labelRevisionPattern = /^[1-9]\d{0,8}$/u;
const droppedGroupHit = (group: DiscoveryGroupKind) =>
  Effect.logWarning('commerce-search.group-hit-dropped').pipe(Effect.annotateLogs({ group }));

/**
 * Plans the Category and Content group pages beside a page from the serving group units the slice points at: the
 * registration of each unit and, for a query with a lexical slot, one relevance page per asked group in Core's
 * lexical plan. An asked group whose slice has no serving pointer fails closed; a query without a lexical slot reads
 * no page but the asked groups stay asked.
 */
export const planGroupPages = Effect.fn('CommerceSearch.planGroupPages')(function* planGroupPages(input: {
  readonly ask: DiscoveryGroupAsk;
  readonly binding: string;
  readonly groupUnits: DiscoveryGroupPointers | undefined;
  readonly guest: Pick<DiscoveryGuest, 'languageTag' | 'storefrontAppId' | 'tenantId'>;
  readonly lexicalPlan: LexicalPlan;
  readonly options: Pick<SearchOptions, 'classWeights' | 'tierOrder'>;
}): Effect.fn.Return<GroupPagePlan, InstanceType<typeof QueryUnavailable>> {
  const { ask, binding, groupUnits, guest, lexicalPlan, options } = input;
  const missing = groupAskOrder.find((group) => ask[group] !== undefined && groupUnits?.[group] === undefined);
  if (missing !== undefined) {
    return yield* refuseCoreQuery('GroupReaderMissing');
  }
  const asked = groupAskOrder.flatMap((group) => {
    const limit = ask[group];
    const pointer = groupUnits?.[group];
    return limit !== undefined && pointer !== undefined ? [{ group, limit, pointer }] : [];
  });
  const planned = yield* Effect.forEach(
    asked,
    ({ group, limit, pointer }) =>
      groupRegistration(
        {
          groupKind: group,
          languageTag: guest.languageTag,
          profile: pointer.profile,
          storefrontAppId: guest.storefrontAppId,
          unitId: pointer.unitId,
        },
        guest.tenantId,
      ).pipe(
        Effect.mapError(unavailableCoreQuery),
        Effect.map(({ registration, unit }) => ({ group, limit, pointer, registration, unit })),
      ),
    { concurrency: 1 },
  );
  const requests = planned.flatMap(({ limit, pointer, unit }): readonly CoreSearchStructuredGroupPageRequestInput[] =>
    lexicalPlan.kind === 'lexical'
      ? [
          {
            binding,
            lexical: { query: lexicalPlan.query, request: lexicalPlan.request },
            order: {
              adjustments: [],
              classWeights: options.classWeights,
              kind: 'relevance',
              priorities: lexicalTierOrder(options.tierOrder),
            },
            pageSize: limit,
            profileFingerprint: pointer.profileFingerprint,
            unit,
          },
        ]
      : [],
  );
  return {
    asked: planned.map(({ group, limit, pointer }) => ({ group, limit, pointer })),
    registrations: planned.map(({ registration }) => registration),
    requests,
  };
});

/** A presented Category hit: the owner's whole label, its revision and the Category it labels. */
interface PresentedCategory {
  readonly categoryId: string;
  readonly labelRevision: number;
  readonly title: string;
}

/** A presented Content hit: the page use and the publication identity the owner check presents back. */
interface PresentedContent {
  readonly contentId: string;
  readonly revisionId: string;
  readonly title: string;
  readonly useKey: string;
  readonly variantId: string;
}

/** The presented Category and Content group pages beside one page. */
export interface PresentedGroups {
  readonly categories?: { readonly hits: readonly PresentedCategory[]; readonly pointer: DiscoveryGroupPointer };
  readonly content?: { readonly hits: readonly PresentedContent[]; readonly pointer: DiscoveryGroupPointer };
}

const stringMetadata = (hit: CoreSearchProjectionHit, key: string): string | undefined => {
  const field = hit.metadata.find((entry) => entry.key === key && entry.kind === 'string');
  return field?.kind === 'string' ? field.value : undefined;
};

const presentCategoryHit = (hit: CoreSearchProjectionHit, tenantId: string): PresentedCategory | undefined => {
  const { ref, sourceRevision } = hit;
  return ref.moduleId === CATEGORY_GROUP_MODULE &&
    ref.resourceType === CATEGORY_GROUP_RESOURCE_TYPE &&
    ref.tenantId === tenantId &&
    sourceRevision !== undefined &&
    labelRevisionPattern.test(sourceRevision)
    ? { categoryId: ref.resourceId, labelRevision: Number(sourceRevision), title: hit.title }
    : undefined;
};

const presentContentHit = (hit: CoreSearchProjectionHit, tenantId: string): PresentedContent | undefined => {
  const { ref } = hit;
  const contentId = stringMetadata(hit, 'content-id');
  const variantId = stringMetadata(hit, 'variant-id');
  const revisionId = stringMetadata(hit, 'revision-id');
  return ref.moduleId === CONTENT_GROUP_MODULE &&
    ref.resourceType === CONTENT_GROUP_RESOURCE_TYPE &&
    ref.tenantId === tenantId &&
    contentId !== undefined &&
    variantId !== undefined &&
    revisionId !== undefined
    ? { contentId, revisionId, title: hit.title, useKey: ref.resourceId, variantId }
    : undefined;
};

const presentHits = <Hit>(
  hits: readonly CoreSearchProjectionHit[],
  group: DiscoveryGroupKind,
  present: (hit: CoreSearchProjectionHit) => Hit | undefined,
) =>
  Effect.forEach(
    hits,
    (hit) => {
      const presented = present(hit);
      return presented === undefined
        ? droppedGroupHit(group).pipe(Effect.as(Option.none<Hit>()))
        : Effect.succeed(Option.some(presented));
    },
    { concurrency: 1 },
  ).pipe(
    Effect.map((results) => {
      const presented: Hit[] = [];
      for (const result of results) {
        if (Option.isSome(result)) {
          presented.push(result.value);
        }
      }
      return presented;
    }),
  );

/**
 * Presents the group pages Core returned for `plan` as Category and Content hits with the identity the owner check
 * needs. A page count that differs from the plan is unavailable; a hit of another source, tenant or shape is dropped
 * and logged without its identity or text.
 */
export const presentGroupHits = Effect.fn('CommerceSearch.presentGroupHits')(function* presentGroupHits(
  plan: GroupPagePlan,
  pages: readonly CoreSearchStructuredGroupPage[] | undefined,
  tenantId: string,
) {
  if (plan.requests.length > 0 && (pages?.length ?? 0) !== plan.requests.length) {
    return yield* unavailableCoreQuery();
  }
  const presented = yield* Effect.forEach(
    plan.asked,
    ({ group, limit, pointer }, index): Effect.Effect<PresentedGroups> => {
      const hits = (plan.requests.length === 0 ? [] : (pages?.[index]?.hits ?? [])).slice(0, limit);
      return group === 'CATEGORIES'
        ? presentHits(hits, group, (hit) => presentCategoryHit(hit, tenantId)).pipe(
            Effect.map((categories): PresentedGroups => ({ categories: { hits: categories, pointer } })),
          )
        : presentHits(hits, group, (hit) => presentContentHit(hit, tenantId)).pipe(
            Effect.map((content): PresentedGroups => ({ content: { hits: content, pointer } })),
          );
    },
    { concurrency: 1 },
  );
  const [first, second] = presented;
  return { ...first, ...second };
});

/* Releasing group hits only through the owners' keyed checks (#1635 #1639 #1769) ------------------ */

/** The keyed check one request asks its owners: the presented keys and serving unit of each presented group. */
export interface GroupHitQuestion {
  readonly categories?: {
    readonly ids: readonly string[];
    readonly labelRevisions: readonly number[];
    readonly unitId: string;
  };
  readonly content?: {
    readonly revisionIds: readonly string[];
    readonly unitId: string;
    readonly useKeys: readonly string[];
    readonly variantIds: readonly string[];
  };
  readonly languageTag: string;
}

/** The raw answers of the one check statement; null for a group the question does not name, or a unit that does not serve. */
export interface GroupHitObservation {
  readonly categories: unknown;
  readonly categoryUnit: unknown;
  readonly content: unknown;
  readonly contentUnit: unknown;
}

/** The owners' one keyed check statement of the fence or recheck transaction. */
export interface GroupHitChecks {
  readonly observe: (question: GroupHitQuestion) => Effect.Effect<GroupHitObservation, EffectDrizzleQueryError>;
}

/** The hits the owners confirmed, in presented order. */
export interface ReleasedGroups {
  readonly categories?: readonly CommerceSearchCategoryHit[];
  readonly content?: readonly CommerceSearchContentHit[];
}

/** The question of the presented groups, in presented order: a presented group is named even without hits. */
export const groupHitQuestion = (presented: PresentedGroups, languageTag: string): GroupHitQuestion => {
  const { categories, content } = presented;
  const categoryQuestion =
    categories === undefined
      ? undefined
      : {
          ids: categories.hits.map(({ categoryId }) => categoryId),
          labelRevisions: categories.hits.map(({ labelRevision }) => labelRevision),
          unitId: categories.pointer.unitId,
        };
  const contentQuestion =
    content === undefined
      ? undefined
      : {
          revisionIds: content.hits.map(({ revisionId }) => revisionId),
          unitId: content.pointer.unitId,
          useKeys: content.hits.map(({ useKey }) => useKey),
          variantIds: content.hits.map(({ variantId }) => variantId),
        };
  if (categoryQuestion !== undefined && contentQuestion !== undefined) {
    return { categories: categoryQuestion, content: contentQuestion, languageTag };
  }
  if (categoryQuestion !== undefined) {
    return { categories: categoryQuestion, languageTag };
  }
  if (contentQuestion !== undefined) {
    return { content: contentQuestion, languageTag };
  }
  return { languageTag };
};

type CategoryCheckAnswer = GroupHitObservation['categories'];
type ContentCheckAnswer = GroupHitObservation['content'];
type UnitCheckAnswer = GroupHitObservation['categoryUnit'];

const decodeGroupUnit = Schema.decodeUnknownOption(
  Schema.Struct({ nextEdgeMs: Schema.OptionFromNullOr(Schema.Number), profileFingerprint: Schema.String }),
);
const decodeCategoryHitsRow = Schema.decodeUnknownOption(PublicCategoryHitsRowSchema);
const decodeContentHitsRow = Schema.decodeUnknownOption(PublishedPageHitsRowSchema);
const decodeReleasedCategoryHit = Schema.decodeUnknownOption(CommerceSearchCategoryHitSchema);
const decodeReleasedContentHit = Schema.decodeUnknownOption(CommerceSearchContentHitSchema);

const catchUpBoundMs = Duration.toMillis(GROUP_CATCH_UP_BOUND);

const unitServes = (answer: UnitCheckAnswer, pointer: DiscoveryGroupPointer, nowMs: number): boolean => {
  const decoded = Option.getOrUndefined(decodeGroupUnit(answer));
  return (
    decoded !== undefined &&
    decoded.profileFingerprint === pointer.profileFingerprint &&
    !Option.exists(decoded.nextEdgeMs, (nextEdgeMs) => nowMs >= nextEdgeMs + catchUpBoundMs)
  );
};

const releaseCategories = (
  presented: NonNullable<PresentedGroups['categories']>,
  answer: CategoryCheckAnswer,
  nowMs: number,
  tenantId: string,
): Option.Option<readonly CommerceSearchCategoryHit[]> => {
  const row = Option.getOrUndefined(decodeCategoryHitsRow(answer));
  if (
    row === undefined ||
    Option.exists(row.oldestImpactAt, (oldestImpactAt) => nowMs - oldestImpactAt >= catchUpBoundMs)
  ) {
    return Option.none();
  }
  const labels = new Map(row.hits.map(({ categoryId, label }) => [categoryId, label]));
  const released: CommerceSearchCategoryHit[] = [];
  for (const { categoryId } of presented.hits) {
    const title = labels.get(categoryId);
    if (title === undefined) {
      continue;
    }
    const hit = decodeReleasedCategoryHit({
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
    });
    if (Option.isNone(hit)) {
      return Option.none();
    }
    released.push(hit.value);
  }
  return Option.some(released);
};

const releaseContent = (
  presented: NonNullable<PresentedGroups['content']>,
  answer: ContentCheckAnswer,
  nowMs: number,
  context: { readonly languageTag: string; readonly tenantId: string },
): Option.Option<readonly CommerceSearchContentHit[]> => {
  const row = Option.getOrUndefined(decodeContentHitsRow(answer));
  if (
    row === undefined ||
    Option.exists(row.oldestChangeAt, (oldestChangeAt) => nowMs - oldestChangeAt >= catchUpBoundMs)
  ) {
    return Option.none();
  }
  const confirmed = new Set(row.useKeys);
  const released: CommerceSearchContentHit[] = [];
  for (const { contentId, revisionId, title, useKey, variantId } of presented.hits) {
    if (!confirmed.has(useKey)) {
      continue;
    }
    const hit = decodeReleasedContentHit({
      identity: {
        contentRef: {
          moduleId: 'commerce.content',
          resourceId: contentId,
          resourceType: 'commerce.content.content',
          tenantId: context.tenantId,
        },
        kind: 'content',
        language: context.languageTag,
        pageUse: useKey,
        publicationRevision: revisionId,
        publicationScope: 'TENANT',
        representationId: variantId,
      },
      title,
    });
    if (Option.isNone(hit)) {
      return Option.none();
    }
    released.push(hit.value);
  }
  return Option.some(released);
};

const releaseCategoryGroup = (
  presented: NonNullable<PresentedGroups['categories']>,
  observed: GroupHitObservation,
  nowMs: number,
  tenantId: string,
): Option.Option<readonly CommerceSearchCategoryHit[]> =>
  unitServes(observed.categoryUnit, presented.pointer, nowMs)
    ? releaseCategories(presented, observed.categories, nowMs, tenantId)
    : Option.none();

const releaseContentGroup = (
  presented: NonNullable<PresentedGroups['content']>,
  observed: GroupHitObservation,
  nowMs: number,
  context: { readonly languageTag: string; readonly tenantId: string },
): Option.Option<readonly CommerceSearchContentHit[]> =>
  unitServes(observed.contentUnit, presented.pointer, nowMs)
    ? releaseContent(presented, observed.content, nowMs, context)
    : Option.none();

/**
 * Releases the presented group hits the owners confirmed within the catch-up bound: a group whose unit is not
 * serving, runs another profile, or changed more than five minutes ago, or whose owner answer does not decode,
 * withholds the whole answer.
 */
export const releaseGroupHits = (
  presented: PresentedGroups,
  observed: GroupHitObservation,
  context: { readonly languageTag: string; readonly now: DateTime.Utc; readonly tenantId: string },
): Option.Option<ReleasedGroups> => {
  const nowMs = DateTime.toEpochMillis(context.now);
  let released: ReleasedGroups = {};
  if (presented.categories !== undefined) {
    const categories = releaseCategoryGroup(presented.categories, observed, nowMs, context.tenantId);
    if (Option.isNone(categories)) {
      return Option.none();
    }
    released = { ...released, categories: categories.value };
  }
  if (presented.content !== undefined) {
    const content = releaseContentGroup(presented.content, observed, nowMs, context);
    if (Option.isNone(content)) {
      return Option.none();
    }
    released = { ...released, content: content.value };
  }
  return Option.some(released);
};

/** The per-request release: each read records a verdict and only identical released groups pass. */
export interface GroupRelease {
  readonly read: (services: { readonly groupHits?: GroupHitChecks | undefined }) => Effect.Effect<void>;
  readonly released: () => Option.Option<ReleasedGroups>;
}

const noteReadFailure = () => noteGuestRefusal('GroupReadFailed');

export const groupRelease = (
  presented: PresentedGroups,
  guest: Pick<DiscoveryGuest, 'languageTag' | 'tenantId'>,
): GroupRelease => {
  const verdicts: Option.Option<ReleasedGroups>[] = [];
  return {
    read: ({ groupHits }) =>
      groupHits === undefined
        ? Effect.sync(() => {
            verdicts.push(Option.none());
          })
        : Effect.gen(function* readGroupRelease() {
            const verdict = yield* Effect.option(
              Effect.gen(function* observeGroupHits() {
                const observed = yield* groupHits
                  .observe(groupHitQuestion(presented, guest.languageTag))
                  .pipe(Effect.tapError(noteReadFailure));
                const now = yield* DateTime.now;
                return releaseGroupHits(presented, observed, {
                  languageTag: guest.languageTag,
                  now,
                  tenantId: guest.tenantId,
                });
              }),
            );
            verdicts.push(Option.flatten(verdict));
          }),
    released: () => {
      const [first, ...rest] = verdicts;
      if (first === undefined || Option.isNone(first)) {
        return Option.none();
      }
      const firstJson = coreSearchStableJson(first.value);
      return rest.every((verdict) => Option.isSome(verdict) && coreSearchStableJson(verdict.value) === firstJson)
        ? first
        : Option.none();
    },
  };
};
