import { CoreSearchProjectionHitSchema, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { MorphologyIdentitySchema } from '@app/core-runtime/search/lexical/contracts';
import { buildStructuredIndexDocument } from '@app/core-runtime/search/structured/build';
import { compileStructuredQuery } from '@app/core-runtime/search/structured/compile';
import {
  coreSearchStableJson,
  coreSearchStructuredGroupPageRequest,
  CoreSearchStructuredGroupPageRequestSchema,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredGroupPage } from '@app/core-runtime/search/structured/contracts';
import { evaluateStructuredPage } from '@app/core-runtime/search/structured/evaluate';
import type { TypoCandidateSource } from '@app/core-runtime/search/structured/model';
import { countTypoTerms, typoIndexKeys } from '@app/core-runtime/search/structured/typo';
import { DateTime, Effect, Logger, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { LexiconRuleSchema } from '../../src/configuration/lexicon/rules.ts';
import { discoveryDefaultsV1, discoveryDefaultsV2 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import {
  ConfigurationScopeSchema,
  lexicalTierOrder,
  SearchOptionsSchema,
} from '../../src/configuration/policy/schema.ts';
import type { SearchOptions } from '../../src/configuration/policy/schema.ts';
import {
  CATEGORY_GROUP_MODULE,
  CATEGORY_GROUP_RESOURCE_TYPE,
  categoryGroupDocument,
  CONTENT_GROUP_MODULE,
  CONTENT_GROUP_RESOURCE_TYPE,
  contentDocumentKey,
  contentGroupDocument,
} from '../../src/projection/groups/documents.ts';
import { GroupUnitIdSchema } from '../../src/projection/groups/units.ts';
import {
  admitContentReferences,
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
import { pageChoiceOf, TEST_STOREFRONT_REGISTRATION } from '../support/group-page-fakes.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import type { DiscoveryGroupPointer, DiscoveryGroupPointers } from '../../src/query/slice-directory.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
const shopChoice = pageChoiceOf(TEST_STOREFRONT_REGISTRATION);
const shop = { languageTag, storefrontAppId };

const pointerOf = (group: 'CATEGORIES' | 'CONTENT', unitId: string) =>
  discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group,
    language: languageTag,
    metrics: [],
    options,
  }).pipe(
    Effect.map((profile): DiscoveryGroupPointer => ({
      pageChoice: group === 'CONTENT' ? Option.some(shopChoice) : Option.none(),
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
      { key: 'named-products', kind: 'strings', value: [] },
    ],
    ref: {
      moduleId: CONTENT_GROUP_MODULE,
      resourceId: contentDocumentKey('TENANT', useKey),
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
  it.effect('asks the Category and Content units the slice points at, with room for owner rejections', () =>
    Effect.gen(function* askUnits() {
      const { all } = yield* pointers;
      const plan = yield* planFor({ CATEGORIES: 5, CONTENT: 2 }, all);
      expect(plan.asked).toEqual([
        { group: 'CATEGORIES', limit: 5, pointer: all.CATEGORIES },
        { group: 'CONTENT', limit: 2, pointer: all.CONTENT },
      ]);
      expect(plan.registrations).toHaveLength(2);
      expect(plan.requests.map(({ pageSize }) => pageSize)).toEqual([10, 4]);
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
        categories: { hits: [], limit: 3, pointer: all.CATEGORIES },
        content: { hits: [], limit: 2, pointer: all.CONTENT },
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
          limit: 5,
          pointer: all.CATEGORIES,
        },
        content: {
          hits: [
            {
              contentId,
              productIds: [],
              publicationScope: 'TENANT',
              revisionId,
              title: 'Židle zahradní',
              useKey,
              variantId,
            },
          ],
          limit: 2,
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

/** A Content index hit of the page use `key` whose title unit names `productIds`. */
const namingHit = (key: string, productIds: readonly string[] = []) =>
  Schema.decodeUnknownSync(CoreSearchProjectionHitSchema)({
    archived: false,
    facets: [],
    metadata: [
      { key: 'content-id', kind: 'string', value: contentId },
      { key: 'variant-id', kind: 'string', value: variantId },
      { key: 'revision-id', kind: 'string', value: revisionId },
      { key: 'named-products', kind: 'strings', value: productIds },
    ],
    ref: {
      moduleId: CONTENT_GROUP_MODULE,
      resourceId: contentDocumentKey('TENANT', key),
      resourceType: CONTENT_GROUP_RESOURCE_TYPE,
      tenantId,
    },
    sourceRevision: revisionId,
    title: key,
  });

/**
 * The Content group a limit of 2 (a read of 4 rows) admits from Core's `reads`, the first read and each refill in
 * turn, when the live release check of each read rejects the Products of its entry in `rejected` (the last one for
 * every later read): the page uses it keeps, what each refill withheld and whether the answer catches up.
 */
const admitted = Effect.fnUntraced(function* admitted(
  reads: readonly CoreSearchStructuredGroupPage['hits'][],
  ...rejected: readonly ReadonlySet<string>[]
) {
  const { all } = yield* pointers;
  const plan = yield* planFor({ CONTENT: 2 }, all);
  const [first = [], ...refills] = reads;
  const pages = [page(first)];
  const withheld: (readonly string[] | undefined)[] = [];
  const { catchingUp, groups } = yield* admitContentReferences(
    { pages, plan, presented: yield* presentGroupHits(plan, pages, tenantId), tenantId },
    (ids) =>
      Effect.sync(() => {
        const now = rejected[Math.min(withheld.length, rejected.length - 1)];
        return { guard: ids, rejected: ids.filter((productId) => now?.has(productId) === true) };
      }),
    (requests) =>
      Effect.sync(() => {
        withheld.push(requests[0]?.withheld);
        const group = page(refills[withheld.length - 1] ?? []);
        return { basis: group.basis, counts: [], groups: [group], hits: [] };
      }),
  );
  return { catchingUp, kept: groups.content?.hits.map((hit) => hit.useKey), withheld };
});

describe('refilling a Content group the live release check left short', () => {
  it.effect('reads nothing more without a drop or when the read left no later page', () =>
    Effect.gen(function* noRefill() {
      const full = [namingHit('a', ['p1']), namingHit('b'), namingHit('c'), namingHit('d')];
      expect(yield* admitted([full], new Set())).toEqual({
        catchingUp: false,
        kept: ['a', 'b', 'c', 'd'],
        withheld: [],
      });
      // Three rows of four: every candidate was read, so nothing can take the dropped page's slot.
      expect(yield* admitted([full.slice(0, 3)], new Set(['p1']))).toEqual({
        catchingUp: false,
        kept: ['b', 'c'],
        withheld: [],
      });
    }),
  );

  it.effect('reads the group again withholding every rejected Product, at most twice', () =>
    Effect.gen(function* refills() {
      const first = [namingHit('a', ['p1']), namingHit('b'), namingHit('c'), namingHit('d')];
      const refilled = [namingHit('b'), namingHit('c'), namingHit('d'), namingHit('e')];
      expect(yield* admitted([first, refilled], new Set(['p1']))).toEqual({
        catchingUp: false,
        kept: ['b', 'c', 'd', 'e'],
        withheld: [['p1']],
      });
      // Each refill meets a page naming another withdrawn Product; after two the group stays short and catches up.
      const second = [namingHit('b'), namingHit('c'), namingHit('d'), namingHit('x', ['p2'])];
      const third = [namingHit('b'), namingHit('c'), namingHit('d'), namingHit('y', ['p3'])];
      expect(yield* admitted([first, second, third], new Set(['p1', 'p2', 'p3']))).toEqual({
        catchingUp: true,
        kept: ['b', 'c', 'd'],
        withheld: [['p1'], ['p1', 'p2']],
      });
    }),
  );

  it.effect('checks a kept page again with its refill, so a Product withdrawn between the reads is not served', () =>
    Effect.gen(function* withdrawnBetween() {
      const first = [namingHit('a', ['p1']), namingHit('b', ['p2']), namingHit('c'), namingHit('d')];
      const second = [namingHit('b', ['p2']), namingHit('c'), namingHit('d'), namingHit('e')];
      const third = [namingHit('c'), namingHit('d'), namingHit('e'), namingHit('f')];
      // `p2` passes the first read's check and is withdrawn before the refill's: `b` goes, and its slot is refilled.
      expect(yield* admitted([first, second, third], new Set(['p1']), new Set(['p1', 'p2']))).toEqual({
        catchingUp: false,
        kept: ['c', 'd', 'e', 'f'],
        withheld: [['p1'], ['p1', 'p2']],
      });
    }),
  );

  it.effect('catches up without a read when more Products are rejected than Core withholds in one read', () =>
    Effect.gen(function* overBound() {
      const named = Array.from({ length: 31 }, (_, index) => `p${String(index + 1)}`);
      const first = [
        namingHit('a', named.slice(0, 30)),
        namingHit('b', named.slice(30)),
        namingHit('c'),
        namingHit('d'),
      ];
      expect(yield* admitted([first], new Set(named))).toEqual({ catchingUp: true, kept: ['c', 'd'], withheld: [] });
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
  hits: useKeys.map((key) => ({ publicationScope: 'TENANT', useKey: key })),
  oldestChangeAt,
  position: '0',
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
          limit: 2,
          pointer: categories,
        },
      };
      expect(groupHitQuestion(presented, shop)).toEqual({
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
        { languageTag, now: DateTime.makeUnsafe(nowMs), storefrontAppId, tenantId },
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
          hits: [
            {
              contentId,
              productIds: [],
              publicationScope: 'TENANT',
              revisionId,
              title: 'Židle zahradní',
              useKey,
              variantId,
            },
          ],
          limit: 2,
          pointer: content,
        },
      };
      expect(groupHitQuestion(presented, shop)).toEqual({
        content: {
          pageChoice: shopChoice,
          publicationScopes: ['TENANT'],
          revisionIds: [revisionId],
          storefrontAppId,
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
        { languageTag, now: DateTime.makeUnsafe(nowMs), storefrontAppId, tenantId },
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
              publicationScope: { kind: 'TENANT' },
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
        categories: { hits: [{ categoryId, labelRevision: 1, title: 'Židle' }], limit: 2, pointer: categories },
        content: {
          hits: [
            {
              contentId,
              productIds: [],
              publicationScope: 'TENANT',
              revisionId,
              title: 'Židle zahradní',
              useKey,
              variantId,
            },
          ],
          limit: 2,
          pointer: content,
        },
      };
      const observed = (overrides: Partial<GroupHitObservation>): GroupHitObservation => ({
        categories: categoryAnswer({ hits: [{ categoryId, label: 'Židle' }], oldestImpactAt: null }),
        categoryUnit: { nextEdgeMs: null, profileFingerprint: categories.profileFingerprint },
        content: contentAnswer(null, [useKey]),
        contentUnit: { nextEdgeMs: null, profileFingerprint: content.profileFingerprint },
        ...overrides,
      });
      const release = (observation: GroupHitObservation) =>
        releaseGroupHits(presented, observation, {
          languageTag,
          now: DateTime.makeUnsafe(nowMs),
          storefrontAppId,
          tenantId,
        });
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
          limit: 2,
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
      const release = groupRelease(presented, { languageTag, storefrontAppId, tenantId });
      expect(Option.isNone(release.released())).toBe(true);
      yield* release.read({ groupHits: checks });
      expect(Option.isSome(release.released())).toBe(true);
      expect(Option.getOrThrow(release.released()).categories).toHaveLength(2);
      yield* release.read({ groupHits: checks });
      expect(reads).toBe(2);
      expect(Option.isNone(release.released())).toBe(true);
      const withoutChecks = groupRelease(presented, { languageTag, storefrontAppId, tenantId });
      yield* withoutChecks.read({});
      expect(Option.isNone(withoutChecks.released())).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});

/* Category and Content group pages over Core matching (#1639 #1640 #1769) --------------------------- */

// Word prefix is a `direct` match in Core: with it on, `zidle` reaches `zidlemi` by prefix before morphology,
// so it is off here to exercise the Czech word form, managed synonym and typo mechanisms of the group page.
const relevanceOptions: SearchOptions = { ...discoveryDefaultsV1.options, wordPrefixEnabled: false };
const relevanceScope = Schema.decodeUnknownSync(ConfigurationScopeSchema)({
  languageTag,
  storefrontAppId,
  tenantId,
});
const relevanceIdentity = Schema.decodeUnknownSync(MorphologyIdentitySchema)({
  analyzerId: 'czech-inflection',
  analyzerVersion: '1',
  dictionaryId: 'cs-fixture',
  dictionaryVersion: '1',
});
const relevanceForms = new Map([
  ['zidle', [1]],
  ['zidlemi', [1]],
  ['zidli', [1]],
]);
const relevanceLexicon = { identity: relevanceIdentity, lookup: (term: string) => relevanceForms.get(term) ?? [] };
const seatSynonym = Schema.decodeUnknownSync(LexiconRuleSchema)({
  from: 'zidle',
  kind: 'ONE_WAY',
  languageTag,
  revision: '1',
  ruleId: 'seat',
  to: ['sedadlo'],
});
const operationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'session:query-group-index',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'query-group-index',
};
const groupScopeId = '7';
const groupUnitIds = {
  CATEGORIES: '7c000000-0000-4000-8000-000000000001',
  CONTENT: '7c000000-0000-4000-8000-000000000002',
} as const;
type GroupName = keyof typeof groupUnitIds;

const groupPointer = (group: GroupName, groupOptions: SearchOptions) =>
  discoveryStructuredProfile({
    analyzer: { identity: relevanceIdentity, kind: 'morphology' },
    group,
    language: languageTag,
    metrics: [],
    options: groupOptions,
  }).pipe(
    Effect.map((profile): DiscoveryGroupPointer => ({
      pageChoice: group === 'CONTENT' ? Option.some(shopChoice) : Option.none(),
      profile,
      profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
      unitId: Schema.decodeUnknownSync(GroupUnitIdSchema)(groupUnitIds[group]),
    })),
  );

const hexSuffix = (index: number) => String(index).padStart(12, '0');
const categoryIdOf = (index: number) => `bbbbbbbb-bbbb-4bbb-8bbb-${hexSuffix(index)}`;
const contentIdOf = (index: number) => `cccccccc-cccc-4ccc-8ccc-${hexSuffix(index)}`;
const revisionIdOf = (index: number) => `dddddddd-dddd-4ddd-8ddd-${hexSuffix(index)}`;
const variantIdOf = (index: number) => `eeeeeeee-eeee-4eee-8eee-${hexSuffix(index)}`;
const pageUseOf = (index: number) => `garden-${index}`;
const resourceIdentityOf = (group: GroupName, index: number) =>
  group === 'CATEGORIES' ? categoryIdOf(index) : pageUseOf(index);

/** One title's owner document in the group's unit shape, carried through Core's production builder. */
const groupDocument = (group: GroupName, title: string, index: number, texts: readonly string[] = []) => {
  const projectionVersion = '1';
  return (bindingOf: Parameters<typeof categoryGroupDocument>[1]['binding']) => {
    const context = { binding: bindingOf, projectionVersion };
    const outcome =
      group === 'CATEGORIES'
        ? categoryGroupDocument({ categoryId: categoryIdOf(index), label: title, labelRevision: 1 }, context)
        : contentGroupDocument(
            {
              contentId: contentIdOf(index),
              namedCatalog: { productIds: [], variantIds: [] },
              publicationScope: 'TENANT',
              revisionId: revisionIdOf(index),
              texts,
              title: Option.some(title),
              useKey: pageUseOf(index),
              variantId: variantIdOf(index),
            },
            context,
          );
    if (outcome.kind !== 'document') {
      throw new Error(`The fixture title ${title} was skipped: ${outcome.reason}`);
    }
    return outcome.document;
  };
};

/** The public-slice typo dictionary of the fixture's built documents, with the SQL lookup's contract. */
const publicTypoSource = (typoTerms: ReadonlyMap<string, number>): TypoCandidateSource => ({
  mode: 'public',
  source: {
    lookup: (keys) => {
      const requested = new Set(keys);
      return Effect.succeed(
        [...typoTerms]
          .filter(([term]) => typoIndexKeys(groupScopeId, term).some((key) => requested.has(key)))
          .map(([term, documentFrequency]) => ({ documentFrequency, term })),
      );
    },
  },
});

/**
 * One real Core group page: the plan, the built index documents, Core's compile and evaluate over the group's
 * profile, and the presentation through `presentGroupHits`. `titles` are the owner documents; the returned hits keep
 * their presented title, tier and position. Resource ids descend along the input, so the identity tie-break is
 * observable.
 */
const searchGroup = Effect.fnUntraced(function* searchGroup(
  group: GroupName,
  query: string,
  titles: readonly string[],
  limit = 24,
  overrides: Partial<SearchOptions> = {},
  texts: readonly string[] = [],
) {
  const groupOptions = yield* Schema.decodeUnknownEffect(SearchOptionsSchema)({ ...relevanceOptions, ...overrides });
  const lexical = yield* planLexical(
    query,
    { lexicon: [seatSynonym], options: groupOptions, protectedIdentityTerms: [], scope: relevanceScope },
    { capability: commerceSearchCapabilityStates['morphology.cs'], identity: relevanceIdentity },
  );
  if (lexical.kind !== 'lexical') {
    throw new Error(`The query ${query} has no lexical slot`);
  }
  const pointer = yield* groupPointer(group, groupOptions);
  const groupPlan = yield* planGroupPages({
    ask: { [group]: limit },
    binding: 'b',
    groupUnits: { [group]: pointer },
    guest: { languageTag, storefrontAppId, tenantId },
    lexicalPlan: lexical,
    options: groupOptions,
  });
  const [rawRequest] = groupPlan.requests;
  if (rawRequest === undefined) {
    throw new Error(`The plan for ${group} has no request`);
  }
  const decoded = yield* Schema.decodeUnknownEffect(CoreSearchStructuredGroupPageRequestSchema)(rawRequest);
  const lexicalScope = decoded.lexical.request.scope;
  const pageRequest = coreSearchStructuredGroupPageRequest(decoded);
  const bindingOf = {
    fingerprint: pointer.profileFingerprint,
    lexicalScope,
    profile: pointer.profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
  const documents = titles.map((title, position) =>
    Result.getOrThrow(
      buildStructuredIndexDocument({
        binding: bindingOf,
        document: groupDocument(group, title, titles.length - position, texts.slice(position, position + 1))(bindingOf),
        keyIds: new Map(),
        lexicon: relevanceLexicon,
      }),
    ),
  );
  const typoTerms = countTypoTerms(documents.map((document) => document.typoTerms));
  const compiled = yield* compileStructuredQuery({
    lexicalScope,
    lexicon: relevanceLexicon,
    profile: pointer.profile,
    request: pageRequest,
    scope: operationalScope,
    scopeId: groupScopeId,
    typo: publicTypoSource(typoTerms),
  });
  const groupPage = Result.getOrThrow(
    evaluateStructuredPage(
      {
        activeRevision: '3',
        documents,
        invalidationRevision: '1',
        profile: pointer.profile,
        scopeId: groupScopeId,
        typoTerms,
      },
      compiled,
      pageRequest,
    ),
  );
  const tiers = groupPage.hits.map((hit) => hit.tier ?? null);
  const presented = yield* presentGroupHits(
    groupPlan,
    [{ basis: groupPage.basis, hits: groupPage.hits.map(({ document }) => document) }],
    tenantId,
  );
  if (group === 'CATEGORIES') {
    const hits = presented.categories?.hits;
    if (hits === undefined) {
      throw new Error('The presented CATEGORIES page is missing');
    }
    return { ids: hits.map((hit) => hit.categoryId), tiers, titles: hits.map(({ title }) => title) };
  }
  const hits = presented.content?.hits;
  if (hits === undefined) {
    throw new Error('The presented CONTENT page is missing');
  }
  return { ids: hits.map((hit) => hit.useKey), tiers, titles: hits.map(({ title }) => title) };
});

describe('Category and Content groups from the index', () => {
  for (const group of ['CATEGORIES', 'CONTENT'] as const) {
    it.effect(`${group} finds a hit by a Czech word form`, () =>
      Effect.gen(function* wordForm() {
        const { tiers, titles } = yield* searchGroup(group, 'zidle', ['Sklad se židlemi']);
        expect(titles).toEqual(['Sklad se židlemi']);
        expect(tiers).toEqual(['morphology']);
      }).pipe(withStandInDatabaseClock),
    );

    it.effect(`${group} finds a hit by a managed synonym only while synonyms are enabled`, () =>
      Effect.gen(function* synonym() {
        const enabled = yield* searchGroup(group, 'zidle', ['Barové sedadlo']);
        expect(enabled.titles).toEqual(['Barové sedadlo']);
        expect(enabled.tiers).toEqual(['synonym']);
        const disabled = yield* searchGroup(group, 'zidle', ['Barové sedadlo'], 24, { synonymsEnabled: false });
        expect(disabled.titles).toEqual([]);
      }).pipe(withStandInDatabaseClock),
    );

    it.effect(`${group} finds a hit by a one-edit typo only while typo correction is enabled`, () =>
      Effect.gen(function* typo() {
        const enabled = yield* searchGroup(group, 'zidle', ['Zidke stojan']);
        expect(enabled.titles).toEqual(['Zidke stojan']);
        expect(enabled.tiers).toEqual(['typo']);
        const disabled = yield* searchGroup(group, 'zidle', ['Zidke stojan'], 24, { typoEnabled: false });
        expect(disabled.titles).toEqual([]);
      }).pipe(withStandInDatabaseClock),
    );

    const ranked = ['Židle', 'Kancelářské židle', 'Sklad se židlemi', 'Barové sedadlo', 'Zidke stojan'];

    it.effect(`${group} ranks exact title, direct, word form, synonym, typo in that order`, () =>
      Effect.gen(function* tierOrder() {
        const { tiers, titles } = yield* searchGroup(group, 'zidle', ranked);
        expect(titles).toEqual(ranked);
        expect(tiers).toEqual(['exact_title', 'direct', 'morphology', 'synonym', 'typo']);
      }).pipe(withStandInDatabaseClock),
    );

    it.effect(`${group} keeps a second ranked window for owner rejection`, () =>
      Effect.gen(function* limitOrder() {
        const { tiers, titles } = yield* searchGroup(group, 'zidle', ranked, 2);
        expect(titles).toEqual(ranked.slice(0, 4));
        expect(tiers).toEqual(['exact_title', 'direct', 'morphology', 'synonym']);
      }).pipe(withStandInDatabaseClock),
    );

    it.effect(`${group} ties order by title, then id`, () =>
      Effect.gen(function* titleTies() {
        // 'Ú' (U+00DA) sorts before 'Š' (U+0160) in Core's code point order, unlike a Czech collation.
        const collated = yield* searchGroup(group, 'zidle', ['Široké židle', 'Úzké židle']);
        expect(collated.titles).toEqual(['Úzké židle', 'Široké židle']);
        expect(collated.tiers).toEqual(['direct', 'direct']);
        // Equal titles keep Core's identity tie-break: resource id ascending in code point order.
        const tied = yield* searchGroup(group, 'zidle', ['Barové židle', 'Barové židle']);
        expect(tied.titles).toEqual(['Barové židle', 'Barové židle']);
        expect(tied.ids).toEqual([resourceIdentityOf(group, 1), resourceIdentityOf(group, 2)]);
      }).pipe(withStandInDatabaseClock),
    );
  }

  const textOn = discoveryDefaultsV2.options.fields;

  it.effect('finds an article by its summary only while Content text is on', () =>
    Effect.gen(function* contentTextOnly() {
      const { titles } = yield* searchGroup('CONTENT', 'udrzbe', ['Péče'], 24, { fields: textOn }, [
        'Návod k údržbě dřevěného stolu',
      ]);
      expect(titles).toEqual(['Péče']);
      const textOff = discoveryDefaultsV1.options.fields;
      const enabledUnit = yield* groupPointer('CONTENT', { ...relevanceOptions, fields: textOn });
      const disabledUnit = yield* groupPointer('CONTENT', { ...relevanceOptions, fields: textOff });
      expect(enabledUnit.profileFingerprint).not.toBe(disabledUnit.profileFingerprint);
      const withoutText = yield* searchGroup('CONTENT', 'udrzbe', ['Péče'], 24, { fields: textOff }, [
        'Návod k údržbě dřevěného stolu',
      ]);
      expect(withoutText.titles).toEqual([]);
    }),
  );

  it.effect('ranks a direct Content title match before a direct summary match in either input order', () =>
    Effect.gen(function* contentTitleFirst() {
      const title = 'Vše o údržbě stolu';
      const summary = 'Návod k údržbě dřevěného stolu';
      const textOptions = { fields: textOn };
      const first = yield* searchGroup('CONTENT', 'udrzbe', [title, 'Péče'], 24, textOptions, ['', summary]);
      const last = yield* searchGroup('CONTENT', 'udrzbe', ['Péče', title], 24, textOptions, [summary, '']);
      expect(first.titles).toEqual([title, 'Péče']);
      expect(last.titles).toEqual([title, 'Péče']);
      // Both are direct matches: the title's field weight orders them, not the input order.
      expect([first.tiers, last.tiers]).toEqual([
        ['direct', 'direct'],
        ['direct', 'direct'],
      ]);
    }),
  );

  it.effect('ranks a direct Content summary ahead of a title found only by a word form or a typo in v2', () =>
    Effect.gen(function* directSummary() {
      const { fields } = discoveryDefaultsV2.options;
      const cases = [
        // `židlemi` is a word form of `židle` in the fixture lexicon.
        { query: 'zidle', summary: 'Návod k výběru židle', tier: 'morphology', title: 'Sklad se židlemi' },
        // `údržba` is no fixture lexeme; it is one edit away from `udrzbe`.
        { query: 'udrzbe', summary: 'Návod k údržbě dřevěného stolu', tier: 'typo', title: 'Údržba stolu' },
      ] as const;
      for (const { query, summary, tier, title } of cases) {
        const first = yield* searchGroup('CONTENT', query, [title, 'Péče'], 24, { fields }, ['', summary]);
        const last = yield* searchGroup('CONTENT', query, ['Péče', title], 24, { fields }, [summary, '']);
        // The tier decides before the field (#1640): a direct text match outranks the title's weaker reason.
        expect([first.titles, last.titles]).toEqual([
          ['Péče', title],
          ['Péče', title],
        ]);
        expect([first.tiers, last.tiers]).toEqual([
          ['direct', tier],
          ['direct', tier],
        ]);
      }
    }),
  );

  it.effect('finds no article by its title while the Content title is off', () =>
    Effect.gen(function* contentTitleOff() {
      const titleOff = textOn.map((field) =>
        field.key.kind === 'CONTENT_TITLE' ? { ...field, enabled: false } : field,
      );
      const byTitle = yield* searchGroup('CONTENT', 'pece', ['Péče o stůl'], 24, { fields: titleOff }, [
        'Návod k údržbě',
      ]);
      expect(byTitle.titles).toEqual([]);
      const byText = yield* searchGroup('CONTENT', 'udrzbe', ['Péče o stůl'], 24, { fields: titleOff }, [
        'Návod k údržbě',
      ]);
      expect(byText.titles).toEqual(['Péče o stůl']);
    }),
  );
});
