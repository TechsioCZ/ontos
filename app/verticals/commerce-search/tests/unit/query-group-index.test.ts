import { CoreSearchProjectionHitSchema } from '@app/core-runtime';
import {
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredGroupPage } from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Logger, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import {
  ConfigurationScopeSchema,
  lexicalTierOrder,
  SearchOptionsSchema,
} from '../../src/configuration/policy/schema.ts';
import {
  CATEGORY_GROUP_MODULE,
  CATEGORY_GROUP_RESOURCE_TYPE,
  CONTENT_GROUP_MODULE,
  CONTENT_GROUP_RESOURCE_TYPE,
} from '../../src/projection/groups/documents.ts';
import { GroupUnitIdSchema } from '../../src/projection/groups/units.ts';
import {
  groupHitQuestion,
  groupRelease,
  planGroupPages,
  presentGroupHits,
  releaseGroupHits,
} from '../../src/query/group-readers.ts';
import type {
  DiscoveryGroupAsk,
  GroupHitChecks,
  GroupHitObservation,
  PresentedGroups,
} from '../../src/query/group-readers.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import type { DiscoveryGroupPointer, DiscoveryGroupPointers } from '../../src/query/slice-directory.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const storefrontAppId = 'tool-shop';
const languageTag = 'cs';
const categoryId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const contentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const revisionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const variantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const useKey = 'garden';
const scope = Schema.decodeUnknownSync(ConfigurationScopeSchema)({ languageTag, storefrontAppId, tenantId });
const options = Schema.decodeUnknownSync(SearchOptionsSchema)({
  ...discoveryDefaultsV1.options,
  morphologyEnabled: false,
});
const binding = 'configuration-1';

const pointerOf = (group: 'CATEGORIES' | 'CONTENT', unitId: string) =>
  discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group,
    language: languageTag,
    metrics: [],
    options,
  }).pipe(
    Effect.map((profile): DiscoveryGroupPointer => ({
      profile,
      profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
      unitId: Schema.decodeUnknownSync(GroupUnitIdSchema)(unitId),
    })),
  );

const pointers = Effect.gen(function* groupPointers() {
  const categories = yield* pointerOf('CATEGORIES', '7c000000-0000-4000-8000-000000000001');
  const content = yield* pointerOf('CONTENT', '7c000000-0000-4000-8000-000000000002');
  return {
    all: { CATEGORIES: categories, CONTENT: content } satisfies DiscoveryGroupPointers,
    categories,
  };
});

const lexicalPlan = (text: string) =>
  planLexical(
    text,
    { lexicon: [], options, protectedIdentityTerms: [], scope },
    { capability: { kind: 'not_installed' } },
  );

const planFor = (ask: DiscoveryGroupAsk, groupUnits?: DiscoveryGroupPointers, text = 'zidle') =>
  Effect.gen(function* plan() {
    const lexical = yield* lexicalPlan(text);
    return yield* planGroupPages({
      ask,
      binding,
      groupUnits,
      guest: { languageTag, storefrontAppId, tenantId },
      lexicalPlan: lexical,
      options,
    });
  });

const categoryHit = (input: { readonly sourceRevision?: string; readonly tenantId?: string }) => {
  const hit = {
    archived: false,
    facets: [],
    metadata: [],
    ref: {
      moduleId: CATEGORY_GROUP_MODULE,
      resourceId: categoryId,
      resourceType: CATEGORY_GROUP_RESOURCE_TYPE,
      tenantId: input.tenantId ?? tenantId,
    },
    title: 'Židle',
  };
  return Schema.decodeUnknownSync(CoreSearchProjectionHitSchema)(
    input.sourceRevision === undefined ? hit : { ...hit, sourceRevision: input.sourceRevision },
  );
};

const contentHit = () =>
  Schema.decodeUnknownSync(CoreSearchProjectionHitSchema)({
    archived: false,
    facets: [],
    metadata: [
      { key: 'content-id', kind: 'string', value: contentId },
      { key: 'variant-id', kind: 'string', value: variantId },
      { key: 'revision-id', kind: 'string', value: revisionId },
    ],
    ref: {
      moduleId: CONTENT_GROUP_MODULE,
      resourceId: useKey,
      resourceType: CONTENT_GROUP_RESOURCE_TYPE,
      tenantId,
    },
    sourceRevision: revisionId,
    title: 'Židle zahradní',
  });

const page = (hits: CoreSearchStructuredGroupPage['hits']): CoreSearchStructuredGroupPage => ({
  basis: { activeRevision: '1', fingerprint: 'a'.repeat(64), invalidationRevision: '1', scopeId: '1' },
  hits,
});

const captureWarnings = () => {
  const entries: { readonly annotations: unknown; readonly message: unknown }[] = [];
  const logger = Logger.make((entry) => {
    const { annotations, level, message } = Logger.formatStructured.log(entry);
    if (level === 'WARN') {
      entries.push({ annotations, message });
    }
  });
  return { entries, record: Effect.provideService(Logger.CurrentLoggers, new Set([logger])) };
};

describe('group pages from the pointed units', () => {
  it.effect('asks the Category and Content units the slice points at, each capped at its limit', () =>
    Effect.gen(function* askUnits() {
      const { all } = yield* pointers;
      const plan = yield* planFor({ CATEGORIES: 5, CONTENT: 2 }, all);
      expect(plan.asked).toEqual([
        { group: 'CATEGORIES', limit: 5, pointer: all.CATEGORIES },
        { group: 'CONTENT', limit: 2, pointer: all.CONTENT },
      ]);
      expect(plan.registrations).toHaveLength(2);
      expect(plan.requests.map(({ pageSize }) => pageSize)).toEqual([5, 2]);
      expect(plan.requests[0]).toMatchObject({
        order: {
          adjustments: [],
          classWeights: options.classWeights,
          kind: 'relevance',
          priorities: lexicalTierOrder(options.tierOrder),
        },
        profileFingerprint: all.CATEGORIES?.profileFingerprint,
      });
      expect(plan.requests[1]?.profileFingerprint).toBe(all.CONTENT?.profileFingerprint);
      expect(plan.requests[0]?.unit).toMatchObject({
        moduleId: CATEGORY_GROUP_MODULE,
        projection: { sliceKey: all.CATEGORIES?.unitId },
        resourceType: CATEGORY_GROUP_RESOURCE_TYPE,
      });
      expect(plan.requests[1]?.unit).toMatchObject({
        moduleId: CONTENT_GROUP_MODULE,
        projection: { sliceKey: all.CONTENT?.unitId },
        resourceType: CONTENT_GROUP_RESOURCE_TYPE,
      });
      expect(plan.requests.map(({ lexical }) => lexical.query)).toEqual(['zidle', 'zidle']);
    }),
  );

  it.effect('answers SEARCH_UNAVAILABLE for an asked group the slice does not point at', () =>
    Effect.gen(function* missingPointer() {
      const { categories } = yield* pointers;
      const failure = yield* Effect.flip(planFor({ CATEGORIES: 2, CONTENT: 1 }, { CATEGORIES: categories }));
      expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
      // A group with no pointer is fine while it is not asked.
      const plan = yield* planFor({ CATEGORIES: 2 }, { CATEGORIES: categories });
      expect(plan.asked.map(({ group }) => group)).toEqual(['CATEGORIES']);
      const noUnits = yield* Effect.flip(planFor({ CONTENT: 1 }));
      expect(noUnits).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
    }),
  );

  it.effect('reads no page for a query without a lexical slot', () =>
    Effect.gen(function* noTerms() {
      const { all } = yield* pointers;
      const plan = yield* planFor({ CATEGORIES: 3, CONTENT: 2 }, all, ' ');
      expect(plan.requests).toEqual([]);
      expect(plan.asked.map(({ group }) => group)).toEqual(['CATEGORIES', 'CONTENT']);
      expect(yield* presentGroupHits(plan, undefined, tenantId)).toEqual({
        categories: { hits: [], pointer: all.CATEGORIES },
        content: { hits: [], pointer: all.CONTENT },
      });
    }),
  );

  it.effect('presents index hits with the identity the owner check needs', () =>
    Effect.gen(function* presentHits() {
      const { all } = yield* pointers;
      const plan = yield* planFor({ CATEGORIES: 5, CONTENT: 2 }, all);
      const { entries, record } = captureWarnings();
      const presented = yield* presentGroupHits(
        plan,
        [
          page([
            categoryHit({ sourceRevision: '3' }),
            categoryHit({ sourceRevision: 'x' }),
            categoryHit({ sourceRevision: '3', tenantId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }),
          ]),
          page([contentHit()]),
        ],
        tenantId,
      ).pipe(record);
      expect(presented).toEqual({
        categories: {
          hits: [{ categoryId, labelRevision: 3, title: 'Židle' }],
          pointer: all.CATEGORIES,
        },
        content: {
          hits: [{ contentId, revisionId, title: 'Židle zahradní', useKey, variantId }],
          pointer: all.CONTENT,
        },
      });
      expect(entries).toEqual([
        { annotations: { group: 'CATEGORIES' }, message: 'commerce-search.group-hit-dropped' },
        { annotations: { group: 'CATEGORIES' }, message: 'commerce-search.group-hit-dropped' },
      ]);
      expect(JSON.stringify(entries)).not.toContain(categoryId);
      expect(JSON.stringify(entries)).not.toContain('Židle');
    }),
  );

  it.effect('fails when Core returns fewer group pages than asked', () =>
    Effect.gen(function* shortPages() {
      const { all } = yield* pointers;
      const plan = yield* planFor({ CATEGORIES: 2, CONTENT: 1 }, all);
      expect(plan.requests).toHaveLength(2);
      const failure = yield* Effect.flip(presentGroupHits(plan, [page([])], tenantId));
      expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
      const missing = yield* Effect.flip(presentGroupHits(plan, undefined, tenantId));
      expect(missing).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
    }),
  );
});

const otherCategoryId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc';
const incarnationId = '11111111-1111-4111-8111-111111111111';
const nowMs = 1_800_000_000_000;

const categoryAnswer = (input: {
  readonly hits: readonly { readonly categoryId: string; readonly label: string }[];
  readonly oldestImpactAt: number | null;
}) => ({
  hits: input.hits,
  incarnation: incarnationId,
  oldestImpactAt: input.oldestImpactAt,
  sourceEpoch: '1',
});

const contentAnswer = (oldestChangeAt: number | null, useKeys: readonly string[]) => ({
  oldestChangeAt,
  position: '0',
  useKeys,
});

describe('releasing group hits through the owners keyed checks', () => {
  it.effect("releases only what the owner confirms, with the owner's whole label", () =>
    Effect.gen(function* exactAccess() {
      const categories = yield* pointerOf('CATEGORIES', '7c000000-0000-4000-8000-000000000001');
      const presented: PresentedGroups = {
        categories: {
          hits: [
            { categoryId, labelRevision: 1, title: 'Židle' },
            { categoryId: otherCategoryId, labelRevision: 2, title: 'Stoly' },
          ],
          pointer: categories,
        },
      };
      expect(groupHitQuestion(presented, languageTag)).toEqual({
        categories: { ids: [categoryId, otherCategoryId], labelRevisions: [1, 2], unitId: categories.unitId },
        languageTag,
      });
      const released = releaseGroupHits(
        presented,
        {
          categories: categoryAnswer({
            hits: [{ categoryId: otherCategoryId, label: 'Dětské židle a stoličky' }],
            oldestImpactAt: null,
          }),
          categoryUnit: { nextEdgeMs: null, profileFingerprint: categories.profileFingerprint },
          content: null,
          contentUnit: null,
        },
        { languageTag, now: DateTime.makeUnsafe(nowMs), tenantId },
      );
      expect(Option.isSome(released)).toBe(true);
      const value = Option.getOrThrow(released);
      expect(value).toEqual({
        categories: [
          {
            identity: {
              categoryRef: {
                moduleId: 'commerce.catalog',
                resourceId: otherCategoryId,
                resourceType: 'commerce.catalog.product-category',
                tenantId,
              },
              kind: 'category',
            },
            title: 'Dětské židle a stoličky',
          },
        ],
      });
      const serialized = coreSearchStableJson(value);
      expect(serialized).toContain('Dětské židle a stoličky');
      expect(serialized).not.toContain(categoryId);
    }),
  );

  it.effect('releases a Content hit with its publication identity', () =>
    Effect.gen(function* contentIdentity() {
      const content = yield* pointerOf('CONTENT', '7c000000-0000-4000-8000-000000000002');
      const presented: PresentedGroups = {
        content: {
          hits: [{ contentId, revisionId, title: 'Židle zahradní', useKey, variantId }],
          pointer: content,
        },
      };
      expect(groupHitQuestion(presented, languageTag)).toEqual({
        content: {
          revisionIds: [revisionId],
          unitId: content.unitId,
          useKeys: [useKey],
          variantIds: [variantId],
        },
        languageTag,
      });
      const released = releaseGroupHits(
        presented,
        {
          categories: null,
          categoryUnit: null,
          content: contentAnswer(null, [useKey]),
          contentUnit: { nextEdgeMs: null, profileFingerprint: content.profileFingerprint },
        },
        { languageTag, now: DateTime.makeUnsafe(nowMs), tenantId },
      );
      expect(Option.isSome(released)).toBe(true);
      expect(Option.getOrThrow(released)).toEqual({
        content: [
          {
            identity: {
              contentRef: {
                moduleId: 'commerce.content',
                resourceId: contentId,
                resourceType: 'commerce.content.content',
                tenantId,
              },
              kind: 'content',
              language: languageTag,
              pageUse: useKey,
              publicationRevision: revisionId,
              publicationScope: 'TENANT',
              representationId: variantId,
            },
            title: 'Židle zahradní',
          },
        ],
      });
    }),
  );

  it.effect('refuses a unit that does not serve, another profile, and a change older than five minutes', () =>
    Effect.gen(function* bounds() {
      const categories = yield* pointerOf('CATEGORIES', '7c000000-0000-4000-8000-000000000001');
      const content = yield* pointerOf('CONTENT', '7c000000-0000-4000-8000-000000000002');
      const presented: PresentedGroups = {
        categories: { hits: [{ categoryId, labelRevision: 1, title: 'Židle' }], pointer: categories },
        content: { hits: [{ contentId, revisionId, title: 'Židle zahradní', useKey, variantId }], pointer: content },
      };
      const observed = (overrides: Partial<GroupHitObservation>): GroupHitObservation => ({
        categories: categoryAnswer({ hits: [{ categoryId, label: 'Židle' }], oldestImpactAt: null }),
        categoryUnit: { nextEdgeMs: null, profileFingerprint: categories.profileFingerprint },
        content: contentAnswer(null, [useKey]),
        contentUnit: { nextEdgeMs: null, profileFingerprint: content.profileFingerprint },
        ...overrides,
      });
      const release = (observation: GroupHitObservation) =>
        releaseGroupHits(presented, observation, { languageTag, now: DateTime.makeUnsafe(nowMs), tenantId });
      expect(Option.isSome(release(observed({})))).toBe(true);
      expect(
        Option.isSome(
          release(
            observed({
              categories: categoryAnswer({
                hits: [{ categoryId, label: 'Židle' }],
                oldestImpactAt: nowMs - 299_000,
              }),
              categoryUnit: { nextEdgeMs: nowMs - 299_000, profileFingerprint: categories.profileFingerprint },
              content: contentAnswer(nowMs - 299_000, [useKey]),
            }),
          ),
        ),
      ).toBe(true);
      expect(Option.isNone(release(observed({ categoryUnit: null })))).toBe(true);
      expect(
        Option.isNone(release(observed({ categoryUnit: { nextEdgeMs: null, profileFingerprint: 'a'.repeat(64) } }))),
      ).toBe(true);
      expect(
        Option.isNone(
          release(
            observed({
              categories: categoryAnswer({
                hits: [{ categoryId, label: 'Židle' }],
                oldestImpactAt: nowMs - 300_000,
              }),
            }),
          ),
        ),
      ).toBe(true);
      expect(
        Option.isNone(
          release(
            observed({
              categoryUnit: { nextEdgeMs: nowMs - 300_000, profileFingerprint: categories.profileFingerprint },
            }),
          ),
        ),
      ).toBe(true);
      expect(Option.isNone(release(observed({ contentUnit: null })))).toBe(true);
      expect(
        Option.isNone(release(observed({ contentUnit: { nextEdgeMs: null, profileFingerprint: 'b'.repeat(64) } }))),
      ).toBe(true);
      expect(Option.isNone(release(observed({ content: contentAnswer(nowMs - 300_000, [useKey]) })))).toBe(true);
    }),
  );

  it.effect('withholds the groups when a recheck releases something else', () =>
    Effect.gen(function* recheck() {
      const categories = yield* pointerOf('CATEGORIES', '7c000000-0000-4000-8000-000000000001');
      const presented: PresentedGroups = {
        categories: {
          hits: [
            { categoryId, labelRevision: 1, title: 'Židle' },
            { categoryId: otherCategoryId, labelRevision: 2, title: 'Stoly' },
          ],
          pointer: categories,
        },
      };
      const unit = { nextEdgeMs: null, profileFingerprint: categories.profileFingerprint };
      const both: GroupHitObservation = {
        categories: categoryAnswer({
          hits: [
            { categoryId, label: 'Židle' },
            { categoryId: otherCategoryId, label: 'Stoly' },
          ],
          oldestImpactAt: null,
        }),
        categoryUnit: unit,
        content: null,
        contentUnit: null,
      };
      const dropped: GroupHitObservation = {
        ...both,
        categories: categoryAnswer({ hits: [{ categoryId, label: 'Židle' }], oldestImpactAt: null }),
      };
      let reads = 0;
      const checks: GroupHitChecks = {
        observe: () => {
          const answer = reads === 0 ? both : dropped;
          reads += 1;
          return Effect.succeed(answer);
        },
      };
      const release = groupRelease(presented, { languageTag, tenantId });
      expect(Option.isNone(release.released())).toBe(true);
      yield* release.read({ groupHits: checks });
      expect(Option.isSome(release.released())).toBe(true);
      expect(Option.getOrThrow(release.released()).categories).toHaveLength(2);
      yield* release.read({ groupHits: checks });
      expect(reads).toBe(2);
      expect(Option.isNone(release.released())).toBe(true);
      const withoutChecks = groupRelease(presented, { languageTag, tenantId });
      yield* withoutChecks.read({});
      expect(Option.isNone(withoutChecks.released())).toBe(true);
    }),
  );
});
