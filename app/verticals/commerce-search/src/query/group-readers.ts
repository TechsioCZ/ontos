/**
 * The Category and Content groups of Full Search and suggestions: their pages are planned from the Core group units
 * the slice points at and presented as hits, then released only through the owners' one keyed check statement of the
 * fence or recheck transaction. An asked group without a serving pointer or a hit the owner does not confirm is
 * unavailable or dropped; there is no other read.
 */

import { MAX_GUEST_COVERAGE_PAGE_PRODUCTS } from '@app/assortment-contracts/guest-discovery-coverage';
import { PublicCategoryHitsRowSchema } from '@app/catalog-selection-contracts/public-category-documents';
import {
  CommerceSearchCategoryHitSchema,
  CommerceSearchContentHitSchema,
} from '@app/commerce-search-contracts/domain/identity';
import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import { PublishedStorefrontHitsRowSchema } from '@app/content-contracts/published-search-documents';
import type { PublishedSearchScope } from '@app/content-contracts/published-search-documents';
import type { CoreSearchProjectionHit, CoreSearchProjectionRegistration } from '@app/core-runtime';
import type {
  CoreSearchStructuredGroupPage,
  CoreSearchStructuredGroupPageRequestInput,
  CoreSearchStructuredPage,
} from '@app/core-runtime/search/structured/contracts';
import {
  CORE_SEARCH_MAX_GROUP_WITHHELD,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Array as Arr, DateTime, Duration, Effect, Option, Schema } from 'effect';

import { readNow } from './read-clock.ts';
import { lexicalTierOrder } from '../configuration/policy/schema.ts';
import type { SearchOptions } from '../configuration/policy/schema.ts';
import { GROUP_CATCH_UP_BOUND } from '../projection/groups/catch-up.ts';
import {
  CATEGORY_GROUP_MODULE,
  CATEGORY_GROUP_RESOURCE_TYPE,
  CONTENT_GROUP_MODULE,
  CONTENT_GROUP_RESOURCE_TYPE,
  CONTENT_NAMED_PRODUCTS,
  contentDocumentKey,
  contentDocumentOf,
} from '../projection/groups/documents.ts';
import type { ContentPageChoice } from '../projection/groups/page-choice.ts';
import { groupRegistration } from '../projection/groups/units.ts';
import type { DesiredGroupUnit, DiscoveryGroupKind } from '../projection/groups/units.ts';
import type { LexicalPlan } from './lexical-plan.ts';
import { noteGuestRefusal } from './guest-timing.ts';
import { refuseCoreQuery, unavailableCoreQuery } from './order.ts';
import type { QueryUnavailable } from './outcome.ts';
import type { DiscoveryGroupPointer, DiscoveryGroupPointers, DiscoveryGuest } from './slice-directory.ts';

/* Group pages read from the group units the slice points at (#1639 #1640 #1769) ------------------ */

/** The limit of each group the request reads; a group missing from the ask is not read. */
export type DiscoveryGroupAsk = Readonly<Partial<Record<DiscoveryGroupKind, number>>>;

/**
 * The pointers of a slice whose unit has the shape this configuration wants under this release for the asking
 * storefront, the one the runner builds (`groupUnitsOfOptions`): a Content unit only of the asking storefront's page
 * choice. A unit of another shape (another profile, one built by an earlier release, or another storefront's or
 * registration's pages) is no reader of its group, exactly like a missing pointer: an asked group answers unavailable
 * until the runner's own pass, which builds the wanted unit by itself, points the slice at it.
 */
export const wantedGroupPointers = (
  pointers: DiscoveryGroupPointers | undefined,
  wanted: readonly Pick<DesiredGroupUnit, 'group' | 'pageChoice' | 'profileFingerprint'>[],
): DiscoveryGroupPointers => {
  const current: Partial<Record<DiscoveryGroupKind, DiscoveryGroupPointer>> = {};
  for (const { group, pageChoice, profileFingerprint } of wanted) {
    const pointer = pointers?.[group];
    if (pointer?.profileFingerprint !== profileFingerprint) {
      continue;
    }
    const actual = pointer.pageChoice;
    const matches =
      group === 'CATEGORIES'
        ? Option.isNone(pageChoice) && Option.isNone(actual)
        : Option.isSome(pageChoice) &&
          Option.isSome(actual) &&
          actual.value.channel === pageChoice.value.channel &&
          actual.value.storefrontApplicationId === pageChoice.value.storefrontApplicationId;
    if (matches) {
      current[group] = pointer;
    }
  }
  return current;
};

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
            pageSize: Math.min(limit * 2, 24),
            // Core knows the profile; the page choice of a Content unit is Search's part of its shape.
            profileFingerprint: coreSearchStructuredProfileFingerprint(pointer.profile),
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

/**
 * A presented Content hit: the target and use of the page, the publication identity the owner check presents back and
 * the Products its title unit names, each one Core already found in the audience's Product page.
 */
interface PresentedContent {
  readonly contentId: string;
  readonly productIds: readonly string[];
  readonly publicationScope: PublishedSearchScope;
  readonly revisionId: string;
  readonly title: string;
  readonly useKey: string;
  readonly variantId: string;
}

/** The presented Category and Content group pages beside one page. */
export interface PresentedGroups {
  readonly categories?: {
    readonly hits: readonly PresentedCategory[];
    readonly limit: number;
    readonly pointer: DiscoveryGroupPointer;
  };
  readonly content?: {
    readonly hits: readonly PresentedContent[];
    readonly limit: number;
    readonly pointer: DiscoveryGroupPointer;
  };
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

const stringsMetadata = (hit: CoreSearchProjectionHit, key: string) => {
  const field = hit.metadata.find((entry) => entry.key === key);
  return field?.kind === 'strings' ? field.value : undefined;
};

const presentContentHit = (hit: CoreSearchProjectionHit, tenantId: string): PresentedContent | undefined => {
  const { ref } = hit;
  const productIds = stringsMetadata(hit, CONTENT_NAMED_PRODUCTS);
  const contentId = stringMetadata(hit, 'content-id');
  const variantId = stringMetadata(hit, 'variant-id');
  const revisionId = stringMetadata(hit, 'revision-id');
  const page = Option.getOrUndefined(contentDocumentOf(ref.resourceId));
  return ref.moduleId === CONTENT_GROUP_MODULE &&
    ref.resourceType === CONTENT_GROUP_RESOURCE_TYPE &&
    ref.tenantId === tenantId &&
    page !== undefined &&
    productIds !== undefined &&
    contentId !== undefined &&
    variantId !== undefined &&
    revisionId !== undefined
    ? { contentId, productIds, ...page, revisionId, title: hit.title, variantId }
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
      const hits = plan.requests.length === 0 ? [] : (pages?.[index]?.hits ?? []);
      return group === 'CATEGORIES'
        ? presentHits(hits, group, (hit) => presentCategoryHit(hit, tenantId)).pipe(
            Effect.map((categories): PresentedGroups => ({ categories: { hits: categories, limit, pointer } })),
          )
        : presentHits(hits, group, (hit) => presentContentHit(hit, tenantId)).pipe(
            Effect.map((content): PresentedGroups => ({ content: { hits: content, limit, pointer } })),
          );
    },
    { concurrency: 1 },
  );
  const [first, second] = presented;
  return { ...first, ...second };
});

/**
 * At most this many reads refill what the live release check dropped after Core's read: of the page's Products, and
 * of the Content group. All of them stand under the one final release check of the answer.
 */
export const LIVE_REFILL_READS = 2;

/** The live release check of the Products some Content hits name: its guard and the Products it does not release. */
type NamedProductCheck<Guard, E, R> = (
  ids: readonly string[],
) => Effect.Effect<{ readonly guard: Guard; readonly rejected: readonly string[] }, E, R>;

type PresentedContentGroup = NonNullable<PresentedGroups['content']>;

/** The hits of one presented Content page whose named Products all pass `verify`, in batches of the coverage bound. */
const checkNamedProducts = Effect.fnUntraced(function* checkNamedProducts<Guard, E, R>(
  content: PresentedContentGroup,
  verify: NamedProductCheck<Guard, E, R>,
) {
  const ids = [...new Set(content.hits.flatMap((hit) => hit.productIds))];
  const answers = yield* Effect.forEach(Arr.chunksOf(ids, MAX_GUEST_COVERAGE_PAGE_PRODUCTS), (batch) => verify(batch), {
    concurrency: 1,
  });
  const rejected = new Set(answers.flatMap((answer) => answer.rejected));
  return {
    content: { ...content, hits: content.hits.filter((hit) => hit.productIds.every((id) => !rejected.has(id))) },
    guards: answers.map((answer) => answer.guard),
    rejected: ids.filter((id) => rejected.has(id)),
  };
});

const CONTENT: DiscoveryGroupKind = 'CONTENT';

/** Whether Core filled the Content page `plan` asked for, so a page after its last hit may exist. */
const contentReadFull = (plan: GroupPagePlan, pages: readonly CoreSearchStructuredGroupPage[] | undefined): boolean => {
  const index = plan.asked.findIndex(({ group }) => group === CONTENT);
  const pageSize = plan.requests[index]?.pageSize;
  return pageSize !== undefined && (pages?.[index]?.hits.length ?? 0) >= pageSize;
};

/** `plan`'s Content read alone, withholding `withheld`; none when the plan reads no Content page. */
const contentRefillPlan = (plan: GroupPagePlan, withheld: readonly string[]): GroupPagePlan | undefined => {
  const index = plan.asked.findIndex(({ group }) => group === CONTENT);
  const asked = plan.asked[index];
  const request = plan.requests[index];
  const [first, ...more] = withheld;
  return asked === undefined || request === undefined || first === undefined
    ? undefined
    : { asked: [asked], registrations: plan.registrations, requests: [{ ...request, withheld: [first, ...more] }] };
};

/** One Content group read as the release check meets it: the plan, Core's pages and their presentation. */
export interface ContentGroupRead {
  readonly pages: readonly CoreSearchStructuredGroupPage[] | undefined;
  readonly plan: GroupPagePlan;
  readonly presented: PresentedGroups;
  readonly tenantId: string;
}

/** What the release check admitted of the Content group, its guards, and whether the answer must catch up. */
interface AdmittedContent<Guard> {
  readonly catchingUp: boolean;
  readonly content: PresentedContentGroup;
  readonly guards: readonly Guard[];
}

/** One read of the Content group: its presented page, whether Core filled it, what it withheld, the refills spent. */
interface ContentRead {
  readonly content: PresentedContentGroup;
  readonly full: boolean;
  readonly refills: number;
  readonly withheld: readonly string[];
}

/** How the Content group is checked and read again: its plan and tenant, the release check and a refill read. */
interface ContentRefill<Guard, E, R, ER, RR> {
  readonly plan: GroupPagePlan;
  readonly reread: (
    requests: readonly CoreSearchStructuredGroupPageRequestInput[],
  ) => Effect.Effect<CoreSearchStructuredPage, ER, RR>;
  readonly tenantId: string;
  readonly verify: NamedProductCheck<Guard, E, R>;
}

/**
 * Checks one Content read and, when the check dropped a page of a full read, reads the group again withholding every
 * Product rejected so far and checks that read in turn, until a read drops nothing or leaves no later page. A refill
 * past `LIVE_REFILL_READS`, or past what Core withholds in one read, is not made: the group stays short and catches up.
 */
const admitContentRead: <Guard, E, R, ER, RR>(
  read: ContentRead,
  refill: ContentRefill<Guard, E, R, ER, RR>,
) => Effect.Effect<AdmittedContent<Guard>, E | ER | InstanceType<typeof QueryUnavailable>, R | RR> = Effect.fnUntraced(
  function* admitContentRead<Guard, E, R, ER, RR>(
    read: ContentRead,
    refill: ContentRefill<Guard, E, R, ER, RR>,
  ): Effect.fn.Return<AdmittedContent<Guard>, E | ER | InstanceType<typeof QueryUnavailable>, R | RR> {
    const checked = yield* checkNamedProducts(read.content, refill.verify);
    const admitted: AdmittedContent<Guard> = { catchingUp: false, content: checked.content, guards: checked.guards };
    if (checked.rejected.length === 0 || !read.full) {
      return admitted;
    }
    const withheld = [...new Set([...read.withheld, ...checked.rejected])];
    const plan = contentRefillPlan(refill.plan, withheld);
    if (plan === undefined || read.refills === LIVE_REFILL_READS || withheld.length > CORE_SEARCH_MAX_GROUP_WITHHELD) {
      return { ...admitted, catchingUp: true };
    }
    const page = yield* refill.reread(plan.requests);
    const { content } = yield* presentGroupHits(plan, page.groups, refill.tenantId);
    if (content === undefined) {
      return yield* unavailableCoreQuery();
    }
    const next: ContentRead = {
      content,
      full: contentReadFull(plan, page.groups),
      refills: read.refills + 1,
      withheld,
    };
    return yield* admitContentRead(next, refill);
  },
);

/**
 * The Content hits whose named Products all pass the same release check as the page's Products. Core read the group
 * for this audience only among pages whose named Products are in its Product page. A Product the live decision
 * withholds since the seal drops its page after Core's read; when that read was full, so a later page may exist, the
 * Content group is read again beside the same page (`reread`) withholding every Product the check rejected so far
 * (Core's `withheld`, before order and limit) and checked again, at most `LIVE_REFILL_READS` times. The group is then
 * the one of an audience to which no page naming such a Product exists. A read that still drops a page while full, or
 * more rejected Products than Core withholds in one read, leaves the group short: `catchingUp` makes the answer the
 * catch-up outcome. A read without a drop costs no second read, and a page that names none no check.
 */
export const admitContentReferences = <Guard, E, R, ER, RR>(
  { pages, plan, presented, tenantId }: ContentGroupRead,
  verify: NamedProductCheck<Guard, E, R>,
  reread: ContentRefill<Guard, E, R, ER, RR>['reread'],
) => {
  if (presented.content === undefined) {
    const guards: readonly Guard[] = [];
    return Effect.succeed({ catchingUp: false, groups: presented, guards });
  }
  return admitContentRead(
    { content: presented.content, full: contentReadFull(plan, pages), refills: 0, withheld: [] },
    { plan, reread, tenantId, verify },
  ).pipe(Effect.map(({ catchingUp, content, guards }) => ({ catchingUp, groups: { ...presented, content }, guards })));
};

/* Releasing group hits only through the owners' keyed checks (#1635 #1639 #1769) ------------------ */

/** The keyed check one request asks its owners: the presented keys and serving unit of each presented group. */
export interface GroupHitQuestion {
  readonly categories?: {
    readonly ids: readonly string[];
    readonly labelRevisions: readonly number[];
    readonly unitId: string;
  };
  readonly content?: {
    /** The page choice of the Content unit; its pages are confirmed for that storefront's targets only. */
    readonly pageChoice: ContentPageChoice;
    readonly publicationScopes: readonly PublishedSearchScope[];
    readonly revisionIds: readonly string[];
    readonly storefrontAppId: string;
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

/** The Content part of the question: the presented pages, for the page choice of the unit they were read from. */
const contentQuestionOf = (
  content: NonNullable<PresentedGroups['content']>,
  { storefrontAppId }: Pick<DiscoveryGuest, 'storefrontAppId'>,
): GroupHitQuestion['content'] => {
  const pageChoice = Option.getOrUndefined(content.pointer.pageChoice);
  if (pageChoice === undefined) {
    return pageChoice;
  }
  return {
    pageChoice,
    publicationScopes: content.hits.map(({ publicationScope }) => publicationScope),
    revisionIds: content.hits.map(({ revisionId }) => revisionId),
    storefrontAppId,
    unitId: content.pointer.unitId,
    useKeys: content.hits.map(({ useKey }) => useKey),
    variantIds: content.hits.map(({ variantId }) => variantId),
  };
};

/**
 * The question of the presented groups, in presented order: a presented group is named even without hits. A Content
 * group is asked for the page choice of the unit it was read from and the asking storefront; a Content unit without
 * one is no question at all, so its group is never released.
 */
export const groupHitQuestion = (
  presented: PresentedGroups,
  guest: Pick<DiscoveryGuest, 'languageTag' | 'storefrontAppId'>,
): GroupHitQuestion => {
  const { languageTag } = guest;
  const { categories } = presented;
  const content = presented.content === undefined ? undefined : contentQuestionOf(presented.content, guest);
  const categoryQuestion =
    categories === undefined
      ? undefined
      : {
          ids: categories.hits.map(({ categoryId }) => categoryId),
          labelRevisions: categories.hits.map(({ labelRevision }) => labelRevision),
          unitId: categories.pointer.unitId,
        };
  const contentQuestion = content;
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
const decodeContentHitsRow = Schema.decodeUnknownOption(PublishedStorefrontHitsRowSchema);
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
    if (released.length === presented.limit) {
      return Option.some(released);
    }
  }
  return Option.some(released);
};

/** The exact target of a released page: the Tenant, or the asking storefront's channel or own Storefront. */
const publicationScopeOf = (
  publicationScope: PublishedSearchScope,
  { channel }: ContentPageChoice,
  storefrontAppId: string,
) => {
  if (publicationScope === 'TENANT') {
    return { kind: publicationScope };
  }
  return publicationScope === 'CHANNEL'
    ? { channel, kind: publicationScope }
    : { channel, kind: publicationScope, storefrontAppId };
};

const releaseContent = (
  presented: NonNullable<PresentedGroups['content']>,
  answer: ContentCheckAnswer,
  nowMs: number,
  context: ReleaseContext,
): Option.Option<readonly CommerceSearchContentHit[]> => {
  const row = Option.getOrUndefined(decodeContentHitsRow(answer));
  const pageChoice = Option.getOrUndefined(presented.pointer.pageChoice);
  if (
    row === undefined ||
    pageChoice === undefined ||
    Option.exists(row.oldestChangeAt, (oldestChangeAt) => nowMs - oldestChangeAt >= catchUpBoundMs)
  ) {
    return Option.none();
  }
  const confirmed = new Set(
    row.hits.map(({ publicationScope, useKey }) => contentDocumentKey(publicationScope, useKey)),
  );
  const released: CommerceSearchContentHit[] = [];
  for (const { contentId, publicationScope, revisionId, title, useKey, variantId } of presented.hits) {
    if (!confirmed.has(contentDocumentKey(publicationScope, useKey))) {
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
        publicationScope: publicationScopeOf(publicationScope, pageChoice, context.storefrontAppId),
        representationId: variantId,
      },
      title,
    });
    if (Option.isNone(hit)) {
      return Option.none();
    }
    released.push(hit.value);
    if (released.length === presented.limit) {
      return Option.some(released);
    }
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

/** What a release is for: the asking storefront and its language, of one Tenant. */
interface ReleaseContext {
  readonly languageTag: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

const releaseContentGroup = (
  presented: NonNullable<PresentedGroups['content']>,
  observed: GroupHitObservation,
  nowMs: number,
  context: ReleaseContext,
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
  context: ReleaseContext & { readonly now: DateTime.Utc },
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
  guest: Pick<DiscoveryGuest, 'languageTag' | 'storefrontAppId' | 'tenantId'>,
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
                  .observe(groupHitQuestion(presented, guest))
                  .pipe(Effect.tapError(noteReadFailure));
                const now = yield* readNow;
                return releaseGroupHits(presented, observed, {
                  languageTag: guest.languageTag,
                  now,
                  storefrontAppId: guest.storefrontAppId,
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
