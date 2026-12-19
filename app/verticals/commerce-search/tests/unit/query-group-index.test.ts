import { CoreSearchProjectionHitSchema } from '@app/core-runtime';
import { coreSearchStructuredProfileFingerprint } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredGroupPage } from '@app/core-runtime/search/structured/contracts';
import { Effect, Logger, Schema } from 'effect';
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
import { presentGroupHits, planGroupPages } from '../../src/query/group-readers.ts';
import type { DiscoveryGroupAsk } from '../../src/query/group-readers.ts';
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
