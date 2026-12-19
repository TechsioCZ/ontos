import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import { CoreSearchProjectionHitSchema } from '@app/core-runtime';
import type { CoreSearchProjectionHit, CoreSearchStructuredStoreService } from '@app/core-runtime';
import type { CoreSearchStructuredGroupPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { coreSearchStructuredProfileFingerprint } from '@app/core-runtime/search/structured/contracts';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Effect, Schema } from 'effect';

import {
  CATEGORY_GROUP_RESOURCE_TYPE,
  CONTENT_GROUP_MODULE,
  CONTENT_GROUP_RESOURCE_TYPE,
} from '../../src/projection/groups/documents.ts';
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

/** A published Content page use as the Content group unit's Core hit: the identity the owner check presents back. */
export const contentIndexHit = ({ identity, title }: CommerceSearchContentHit): CoreSearchProjectionHit =>
  Schema.decodeUnknownSync(CoreSearchProjectionHitSchema)({
    archived: false,
    facets: [],
    metadata: [
      { key: 'content-id', kind: 'string', value: identity.contentRef.resourceId },
      { key: 'variant-id', kind: 'string', value: identity.representationId },
      { key: 'revision-id', kind: 'string', value: identity.publicationRevision },
    ],
    ref: {
      moduleId: CONTENT_GROUP_MODULE,
      resourceId: identity.pageUse,
      resourceType: CONTENT_GROUP_RESOURCE_TYPE,
      tenantId: identity.contentRef.tenantId,
    },
    sourceRevision: identity.publicationRevision,
    title,
  });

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

const unitId = (value: string) => Schema.decodeUnknownSync(GroupUnitIdSchema)(value);

/** The serving group unit pointers a slice holds for the test's group profile. */
export const groupPointersOf = (profile: DiscoveryGroupPointer['profile']): DiscoveryGroupPointers => {
  const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
  const pointer = (unit: string): DiscoveryGroupPointer => ({ profile, profileFingerprint, unitId: unitId(unit) });
  return {
    CATEGORIES: pointer('7c000000-0000-4000-8000-000000000001'),
    CONTENT: pointer('7c000000-0000-4000-8000-000000000002'),
  };
};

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
    oldestChangeAt: null,
    position: '1',
    useKeys: content.useKeys.filter((useKey, index) =>
      hits.some(
        ({ identity }) =>
          identity.pageUse === useKey &&
          identity.representationId === content.variantIds[index] &&
          identity.publicationRevision === content.revisionIds[index],
      ),
    ),
  };
};

/**
 * The owners' keyed check as the fence or recheck transaction runs it, answered from the test's owner state at that
 * moment; each group names its unit only while the question names the group.
 */
export const ownerGroupChecks = (
  owner: {
    readonly categories: () => readonly CommerceSearchCategoryHit[];
    readonly content: () => readonly CommerceSearchContentHit[];
    readonly observed?: (question: GroupHitQuestion) => Effect.Effect<void, EffectDrizzleQueryError>;
  },
  pointers: DiscoveryGroupPointers,
): GroupHitChecks => ({
  observe: (question) =>
    (owner.observed?.(question) ?? Effect.void).pipe(
      Effect.map(() => ({
        categories: categoryAnswer(question, owner),
        categoryUnit: question.categories === undefined ? null : unitAnswer(pointers.CATEGORIES),
        content: contentAnswer(question, owner),
        contentUnit: question.content === undefined ? null : unitAnswer(pointers.CONTENT),
      })),
    ),
});
