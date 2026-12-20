import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import { CoreSearchProjectionHitSchema } from '@app/core-runtime';
import type { CoreSearchProjectionHit, CoreSearchStructuredStoreService } from '@app/core-runtime';
import type { CoreSearchStructuredGroupPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import {
  coreSearchStableDigest,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Effect, Option, Schema } from 'effect';

import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import type { SearchOptions } from '../../src/configuration/policy/schema.ts';

import {
  CATEGORY_GROUP_RESOURCE_TYPE,
  CONTENT_GROUP_MODULE,
  CONTENT_GROUP_RESOURCE_TYPE,
  contentDocumentKey,
} from '../../src/projection/groups/documents.ts';
import { ContentPageChoiceSchema } from '../../src/projection/groups/page-choice.ts';
import type { ContentPageChoice } from '../../src/projection/groups/page-choice.ts';
import { GroupUnitIdSchema } from '../../src/projection/groups/units.ts';
import type { DiscoveryGroupKind } from '../../src/projection/groups/units.ts';
import type { GroupHitChecks, GroupHitQuestion } from '../../src/query/group-readers.ts';
import type { DiscoveryGroupPointer, DiscoveryGroupPointers } from '../../src/query/slice-directory.ts';

/*
 * Core group pages and the owners' keyed check as the storefront query path meets them, answered from a test's owner
 * state: one group page per planned group request, and the owners' check answers the presented keys it still holds.
 */

/** A public Category as the Category group unit's Core hit: its label title and revision. */
export const categoryIndexHit = (hit: CommerceSearchCategoryHit, labelRevision = 1): CoreSearchProjectionHit =>
  Schema.decodeUnknownSync(CoreSearchProjectionHitSchema)({
    archived: false,
    facets: [],
    metadata: [],
    ref: hit.identity.categoryRef,
    sourceRevision: String(labelRevision),
    title: hit.title,
  });

/** The target a test Content hit is determined at: the Tenant unless its identity names another. */
const scopeOfHit = ({ identity }: CommerceSearchContentHit) => identity.publicationScope?.kind ?? 'TENANT';

/** A published Content page as the Content group unit's Core hit: the identity the owner check presents back. */
export const contentIndexHit = (hit: CommerceSearchContentHit): CoreSearchProjectionHit => {
  const { identity, title } = hit;
  return Schema.decodeUnknownSync(CoreSearchProjectionHitSchema)({
    archived: false,
    facets: [],
    metadata: [
      { key: 'content-id', kind: 'string', value: identity.contentRef.resourceId },
      { key: 'variant-id', kind: 'string', value: identity.representationId },
      { key: 'revision-id', kind: 'string', value: identity.publicationRevision },
      { key: 'named-products', kind: 'strings', value: [] },
    ],
    ref: {
      moduleId: CONTENT_GROUP_MODULE,
      resourceId: contentDocumentKey(scopeOfHit(hit), identity.pageUse),
      resourceType: CONTENT_GROUP_RESOURCE_TYPE,
      tenantId: identity.contentRef.tenantId,
    },
    sourceRevision: identity.publicationRevision,
    title,
  });
};

const CATEGORIES: DiscoveryGroupKind = 'CATEGORIES';

/**
 * A structured store whose page read is the store's own, and whose planned group pages are the test's hits for each
 * group, sliced to the requested page size; the planned requests are recorded in `seen`.
 */
export const withGroupPages = (
  store: CoreSearchStructuredStoreService,
  pages: (group: DiscoveryGroupKind) => readonly CoreSearchProjectionHit[],
  seen: CoreSearchStructuredGroupPageRequestInput[] = [],
): CoreSearchStructuredStoreService => ({
  ...store,
  queryPage: (request, scope, constraint, groups) =>
    store.queryPage(request, scope, constraint).pipe(
      Effect.map((page) => {
        if (groups === undefined || groups.length === 0) {
          return page;
        }
        seen.push(...groups);
        return {
          ...page,
          groups: groups.map((group) => ({
            basis: page.basis,
            hits: pages(group.unit.resourceType === CATEGORY_GROUP_RESOURCE_TYPE ? CATEGORIES : 'CONTENT').slice(
              0,
              group.pageSize,
            ),
          })),
        };
      }),
    ),
});

/**
 * A structured store whose Category group pages are the test's hits and whose Content group is read by Core itself, in
 * the same read as the page: a real Content unit registered beside the lane (`content-group-unit.ts`).
 */
export const withCategoryPages = (
  store: CoreSearchStructuredStoreService,
  categories: () => readonly CoreSearchProjectionHit[],
): CoreSearchStructuredStoreService => ({
  ...store,
  queryPage: (request, scope, constraint, groups) => {
    const asked = groups ?? [];
    const read = asked.filter(({ unit }) => unit.resourceType !== CATEGORY_GROUP_RESOURCE_TYPE);
    return store.queryPage(request, scope, constraint, read.length === 0 ? undefined : read).pipe(
      Effect.flatMap((page) =>
        Effect.forEach(
          asked,
          (group) => {
            if (group.unit.resourceType === CATEGORY_GROUP_RESOURCE_TYPE) {
              return Effect.succeed({ basis: page.basis, hits: categories().slice(0, group.pageSize) });
            }
            const core = page.groups?.[read.indexOf(group)];
            return core === undefined ? Effect.die('Core answered no Content group page') : Effect.succeed(core);
          },
          { concurrency: 1 },
        ).pipe(Effect.map((pages) => (asked.length === 0 ? page : { ...page, groups: pages }))),
      ),
    );
  },
});

const unitId = (value: string) => Schema.decodeUnknownSync(GroupUnitIdSchema)(value);
/** The Content unit every slice of these tests points at. */
export const CONTENT_UNIT_ID = '7c000000-0000-4000-8000-000000000002';

/** The registration the Shell verified the test storefront's client for: its Content unit holds its pages. */
export const TEST_STOREFRONT_REGISTRATION = '5e000000-0000-4000-8000-000000000001';

/** A storefront's Content page choice on a channel for a registration. */
export const pageChoiceOf = (storefrontApplicationId: string, channel: ContentPageChoice['channel'] = 'B2C') =>
  Schema.decodeUnknownSync(ContentPageChoiceSchema)({ channel, storefrontApplicationId });

/**
 * The serving group unit pointers a slice holds: each at a unit of the group profile the configuration's options
 * derive under this release, as the runner builds it, so the query reads it as the group's unit; the Content unit is
 * the one of `pageChoice`, the asking storefront's.
 */
export const groupPointersOf = Effect.fnUntraced(function* groupPointersOf(
  language: 'cs' | 'en',
  options: SearchOptions = discoveryDefaultsV1.options,
  pageChoice: ContentPageChoice = pageChoiceOf(TEST_STOREFRONT_REGISTRATION),
) {
  const pointer = Effect.fnUntraced(function* pointer(group: DiscoveryGroupKind, unit: string) {
    const profile = yield* discoveryStructuredProfile({
      analyzer: { kind: 'none' },
      group,
      language,
      metrics: [],
      options,
    });
    const fingerprint = coreSearchStructuredProfileFingerprint(profile);
    const content = group === 'CONTENT';
    return {
      pageChoice: content ? Option.some(pageChoice) : Option.none(),
      profile,
      profileFingerprint: content
        ? coreSearchStableDigest([fingerprint, pageChoice.channel, pageChoice.storefrontApplicationId])
        : fingerprint,
      unitId: unitId(unit),
    } satisfies DiscoveryGroupPointer;
  });
  return {
    CATEGORIES: yield* pointer(CATEGORIES, '7c000000-0000-4000-8000-000000000001'),
    CONTENT: yield* pointer('CONTENT', CONTENT_UNIT_ID),
  };
});

const unitAnswer = (pointer: DiscoveryGroupPointer | undefined) =>
  pointer === undefined ? null : { nextEdgeMs: null, profileFingerprint: pointer.profileFingerprint };

const categoryAnswer = (
  question: GroupHitQuestion,
  owner: { readonly categories: () => readonly CommerceSearchCategoryHit[] },
) => {
  if (question.categories === undefined) {
    return null;
  }
  const owned = new Map(owner.categories().map((hit) => [hit.identity.categoryRef.resourceId, hit]));
  return {
    hits: question.categories.ids.flatMap((categoryId) => {
      const hit = owned.get(categoryId);
      return hit === undefined ? [] : [{ categoryId, label: hit.title }];
    }),
    incarnation: '60000000-0000-4000-8000-000000000001',
    oldestImpactAt: null,
    sourceEpoch: '1',
  };
};

const contentAnswer = (
  question: GroupHitQuestion,
  owner: { readonly content: () => readonly CommerceSearchContentHit[] },
) => {
  const { content } = question;
  if (content === undefined) {
    return null;
  }
  const hits = owner.content();
  return {
    hits: content.useKeys.flatMap((useKey, index) => {
      const publicationScope = content.publicationScopes[index];
      return hits.some(
        (hit) =>
          hit.identity.pageUse === useKey &&
          scopeOfHit(hit) === publicationScope &&
          hit.identity.representationId === content.variantIds[index] &&
          hit.identity.publicationRevision === content.revisionIds[index],
      )
        ? [{ publicationScope, useKey }]
        : [];
    }),
    oldestChangeAt: null,
    position: '1',
  };
};

/** The Content unit of the page choice the question names, among the slices' pointers. */
const contentUnitOf = (sets: readonly DiscoveryGroupPointers[], question: GroupHitQuestion) => {
  const asked = question.content?.pageChoice;
  return sets
    .map(({ CONTENT }) => CONTENT)
    .find(
      (pointer) =>
        asked !== undefined &&
        Option.exists(
          pointer?.pageChoice ?? Option.none(),
          ({ channel, storefrontApplicationId }) =>
            channel === asked.channel && storefrontApplicationId === asked.storefrontApplicationId,
        ),
    );
};

/**
 * The owners' keyed check as the fence or recheck transaction runs it, answered from the test's owner state at that
 * moment; each group names its unit only while the question names the group, the Content unit of the page choice the
 * question names among the slices' pointers.
 */
export const ownerGroupChecks = (
  owner: {
    readonly categories: () => readonly CommerceSearchCategoryHit[];
    readonly content: () => readonly CommerceSearchContentHit[];
    readonly observed?: (question: GroupHitQuestion) => Effect.Effect<void, EffectDrizzleQueryError>;
  },
  pointers: DiscoveryGroupPointers,
  ...others: readonly DiscoveryGroupPointers[]
): GroupHitChecks => ({
  observe: (question) =>
    (owner.observed?.(question) ?? Effect.void).pipe(
      Effect.map(() => ({
        categories: categoryAnswer(question, owner),
        categoryUnit: question.categories === undefined ? null : unitAnswer(pointers.CATEGORIES),
        content: contentAnswer(question, owner),
        contentUnit: question.content === undefined ? null : unitAnswer(contentUnitOf([pointers, ...others], question)),
      })),
    ),
});
