import type { ScopedTransactionExecutor } from '@app/core-runtime';
import {
  and,
  count,
  countDistinct,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Option, Predicate, Schema } from 'effect';

import { ItemChangeSchema } from '../../shared/diagnostic-contracts.ts';
import type {
  ItemExplanationRequestContract,
  ProblemGroupsRequestContract,
  ProblemGroupsResponseContract,
} from '../../shared/diagnostic-contracts.ts';
import { attemptItems, configurationEntries, publicationRevisions, publishedRevisions } from '../database/schema.ts';
import { GenerationAttemptIdSchema, PublicationRevisionIdSchema } from '../domain/identifiers.ts';
import { itemIdentityKey, selectionPartOfKey } from '../domain/items.ts';
import { OfferOverrideValueSchema } from '../feeds/configuration.ts';
import { storableText } from '../lifecycle/diagnostics.ts';
import { BASELINE_ROWS, comparedAttemptOf } from '../lifecycle/item-records.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { observeLatestAttempt, reasonOf } from './attempt-observation.ts';
import type { AttemptObservation } from './attempt-observation.ts';
import { stopGuidanceOf } from './guidance.ts';
import { ItemKeySchema } from './item-key.ts';
import { FINDING_LISTS, findingGuidance, findingOf, HELD_BACK_LISTS, standingFindings } from './problem-findings.ts';
import type { FindingEffect } from './problem-findings.ts';
import { holdTarget } from './target-store.ts';
import { readTarget } from './target-summary.ts';

/*
 * The items of one target that are not in its file, and why (#1742). A count is of distinct items, never of reasons,
 * and says whether it is the whole number. What no finished attempt recorded is absent, never zero.
 */

/** The most item keys one page names for one group. */
const GROUP_KEY_LIMIT = 20;

const decodeItemChange = (change: string | null) =>
  Schema.decodeUnknownEffect(ItemChangeSchema)(change).pipe(Effect.orDie);

/** The answer of `problem-groups` while it is filled: what there is nothing to say about is left out, never empty. */
type DraftProblemGroups = {
  -readonly [Key in keyof typeof ProblemGroupsResponseContract.Type]: (typeof ProblemGroupsResponseContract.Type)[Key];
};

const activeEntries = (tenantId: string, targetId: string) =>
  and(
    eq(configurationEntries.tenantId, tenantId),
    eq(configurationEntries.targetId, targetId),
    isNull(configurationEntries.retiredVersion),
  );

/** A count of distinct items is the whole number only when every entry of the lists it reads was kept. */
const exactOver = (observation: AttemptObservation, lists: readonly string[]): boolean => {
  const read = new Set(lists);
  return (
    observation.wholeSetJudged && FINDING_LISTS.every(([list]) => !read.has(list) || observation.omitted(list) === 0)
  );
};

/** How many entries neither the report nor the per-item record keeps, by what they would have said about an item. */
const omittedEntries = (observation: AttemptObservation) => {
  const of = (effect: FindingEffect) =>
    FINDING_LISTS.filter(([, listed]) => listed === effect).reduce(
      (total, [list]) => total + observation.omitted(list),
      0,
    );
  return { heldBack: of('HELD_BACK'), notes: of('NOTE'), settings: of('SETTING') };
};

/**
 * The findings of one recorded attempt that still say something under the Tenant's rules as they stand: the condition of
 * `standingFindings`, applied where the rows are, so that every item can be counted and paged.
 */
const standingRows = (transaction: ScopedTransactionExecutor, targetId: string, attemptId: string) => {
  const { tenantId } = transaction.scope;
  const ruleNaming = (kind: SQL) =>
    transaction
      .select({ kind: configurationEntries.kind })
      .from(configurationEntries)
      .where(and(activeEntries(tenantId, targetId), kind, eq(configurationEntries.subjectKey, attemptItems.itemKey)));
  const ofKind = (kind: string) => ruleNaming(eq(configurationEntries.kind, kind));
  // An exclusion names the item's Selection: its key without the quantity (`selectionPartOfKey`).
  const exclusion = transaction
    .select({ kind: configurationEntries.kind })
    .from(configurationEntries)
    .where(
      and(
        activeEntries(tenantId, targetId),
        eq(configurationEntries.kind, 'EXCLUSION'),
        eq(configurationEntries.subjectKey, sql`regexp_replace(${attemptItems.itemKey}, '\\|[^|]*\\|[^|]*$', '')`),
      ),
    );
  return and(
    eq(attemptItems.tenantId, tenantId),
    eq(attemptItems.attemptId, attemptId),
    or(
      and(
        eq(attemptItems.effect, 'SETTING'),
        exists(ruleNaming(sql`${configurationEntries.kind} = ${attemptItems.reason}`)),
      ),
      and(
        ne(attemptItems.effect, 'SETTING'),
        or(
          and(eq(attemptItems.reason, 'TENANT_EXCLUDED'), exists(exclusion)),
          and(
            eq(attemptItems.reason, 'CONFIGURATION_NOT_SELECTED'),
            notExists(ofKind('PRODUCT_CONFIGURATION_SELECTION')),
          ),
          notInArray(attemptItems.reason, ['TENANT_EXCLUDED', 'CONFIGURATION_NOT_SELECTED']),
        ),
      ),
    ),
  );
};

/** One page of the item keys some rows name, in the order the build judged the items. */
const itemKeyPage = Effect.fn('ProblemReads.keys')(function* itemKeyPage(
  transaction: ScopedTransactionExecutor,
  rows: SQL | undefined,
  offset: number,
) {
  const page = yield* transaction
    .select({ itemKey: attemptItems.itemKey })
    .from(attemptItems)
    .where(rows)
    .groupBy(attemptItems.itemKey)
    .orderBy(sql`min(${attemptItems.position})`)
    .limit(GROUP_KEY_LIMIT)
    .offset(offset)
    .pipe(withLifecyclePersistenceFailure);
  return page.map(({ itemKey }) => ItemKeySchema.make(itemKey));
});

/** A field note's detail is the rule the field broke, so it separates groups; any other detail speaks of one item. */
const NOTE_DETAIL = sql<string | null>`case when ${attemptItems.list} = 'fieldNotes' then ${attemptItems.detail} end`;

const findingGroups = Effect.fn('ProblemReads.findingGroups')(function* findingGroups(
  transaction: ScopedTransactionExecutor,
  standing: SQL | undefined,
  observation: AttemptObservation,
  offset: number,
) {
  const grouped = yield* transaction
    .select({
      detail: NOTE_DETAIL,
      fact: attemptItems.fact,
      items: countDistinct(attemptItems.itemKey),
      lists: sql<string>`string_agg(distinct ${attemptItems.list}, ',')`,
      reason: attemptItems.reason,
    })
    .from(attemptItems)
    .where(standing)
    .groupBy(attemptItems.effect, attemptItems.reason, attemptItems.fact, NOTE_DETAIL)
    .orderBy(sql`min(${attemptItems.position})`)
    .pipe(withLifecyclePersistenceFailure);
  return yield* Effect.forEach(
    grouped,
    Effect.fnUntraced(function* groupOf({ detail, fact, items, lists, reason }) {
      const listed = lists.split(',');
      const [list] = FINDING_LISTS.find(([name]) => listed.includes(name)) ?? FINDING_LISTS[0];
      const first = findingOf({ detail: detail ?? undefined, key: '', list, reason: reason ?? '' });
      const finding = fact === null ? first : { ...first, fact };
      const members = and(
        standing,
        eq(attemptItems.effect, finding.effect),
        eq(attemptItems.reason, finding.reason),
        fact === null ? isNull(attemptItems.fact) : eq(attemptItems.fact, fact),
        sql`${NOTE_DETAIL} is not distinct from ${detail}`,
      );
      const group = {
        effect: finding.effect,
        guidance: findingGuidance(finding),
        itemKeys: yield* itemKeyPage(transaction, members, offset),
        items: { count: items, exact: exactOver(observation, listed) },
        reason: finding.reason,
      };
      return fact === null ? group : { ...group, fact };
    }),
    { concurrency: 1 },
  );
});

/**
 * The last pass that judged the whole set, and the rows of it that still say what became of an item (#1739). When the
 * newest finished attempt is another one, which compared nothing, only the baseline that pass left is read (what it
 * listed or could not tell had ended), as unverified, so nothing is reported new, changed or ended.
 */
const comparedPass = Effect.fn('ProblemReads.compared')(function* comparedPass(
  transaction: ScopedTransactionExecutor,
  targetId: string,
  observation: AttemptObservation,
) {
  const comparedAttemptId = yield* comparedAttemptOf(transaction, targetId);
  if (comparedAttemptId === undefined) {
    return Option.none();
  }
  const newest = comparedAttemptId === observation.coverage.attemptId;
  const rows = and(
    eq(attemptItems.tenantId, transaction.scope.tenantId),
    eq(attemptItems.attemptId, comparedAttemptId),
    newest ? inArray(attemptItems.list, ['listed', 'ended']) : BASELINE_ROWS,
  );
  return Option.some({ comparedAttemptId, newest, rows });
});

/** What became of the items between passes. */
const itemChanges = Effect.fn('ProblemReads.changes')(function* itemChanges(
  transaction: ScopedTransactionExecutor,
  targetId: string,
  observation: AttemptObservation,
  offset: number,
) {
  const compared = yield* comparedPass(transaction, targetId, observation);
  if (Option.isNone(compared)) {
    return Option.none();
  }
  const { comparedAttemptId, newest, rows: recorded } = compared.value;
  const change = newest ? sql<string>`${attemptItems.change}` : sql<string>`'UNVERIFIED'`;
  const counted = yield* transaction
    .select({ change, items: countDistinct(attemptItems.itemKey) })
    .from(attemptItems)
    .where(recorded)
    .groupBy(...(newest ? [attemptItems.change] : [attemptItems.attemptId]))
    .orderBy(sql`min(${attemptItems.position})`)
    .pipe(withLifecyclePersistenceFailure);
  const groups = yield* Effect.forEach(
    counted,
    Effect.fnUntraced(function* changeGroupOf(group) {
      const members = newest ? and(recorded, eq(attemptItems.change, group.change)) : recorded;
      return {
        change: yield* decodeItemChange(group.change),
        itemKeys: yield* itemKeyPage(transaction, members, offset),
        items: group.items,
      };
    }),
    { concurrency: 1 },
  );
  return Option.some({ comparedAttemptId: GenerationAttemptIdSchema.make(comparedAttemptId), groups });
});

export const problemGroups = Effect.fn('ProblemReads.groups')(function* problemGroups(
  transaction: ScopedTransactionExecutor,
  { itemKeyOffset = 0, targetId }: typeof ProblemGroupsRequestContract.Type,
) {
  yield* holdTarget(transaction, targetId);
  const { summary, target } = yield* readTarget(transaction, targetId);
  const [observation, [excluded]] = yield* Effect.all(
    [
      observeLatestAttempt(transaction, target),
      transaction
        .select({ total: count() })
        .from(configurationEntries)
        .where(and(activeEntries(transaction.scope.tenantId, targetId), eq(configurationEntries.kind, 'EXCLUSION')))
        .pipe(withLifecyclePersistenceFailure),
    ],
    { concurrency: 1 },
  );
  const { attemptId } = observation.coverage;
  const standing = attemptId === undefined ? undefined : standingRows(transaction, targetId, attemptId);
  const groups = standing === undefined ? [] : yield* findingGroups(transaction, standing, observation, itemKeyOffset);
  const changes = yield* itemChanges(transaction, targetId, observation, itemKeyOffset);
  const nextOffset = itemKeyOffset + GROUP_KEY_LIMIT;
  const answered: DraftProblemGroups = {
    coverage: observation.coverage,
    excludedByTenant: excluded?.total ?? 0,
    groups,
    targetId: summary.targetId,
  };
  if (Option.isSome(changes)) {
    answered.itemChanges = changes.value;
  }
  if (
    groups.some(({ items }) => items.count > nextOffset) ||
    Option.exists(changes, (stated) => stated.groups.some(({ items }) => items > nextOffset))
  ) {
    answered.nextItemKeyOffset = nextOffset;
  }
  if (observation.report !== undefined && standing !== undefined) {
    const [heldBack] = yield* transaction
      .select({ total: countDistinct(attemptItems.itemKey) })
      .from(attemptItems)
      .where(and(standing, eq(attemptItems.effect, 'HELD_BACK')))
      .pipe(withLifecyclePersistenceFailure);
    answered.affectedItems = { count: heldBack?.total ?? 0, exact: exactOver(observation, HELD_BACK_LISTS) };
    answered.entriesOmitted = omittedEntries(observation);
  }
  if (observation.failureReason !== undefined) {
    const reason = reasonOf(observation.failureReason);
    answered.attemptReason = {
      guidance: stopGuidanceOf(reason, observation.failureDetail),
      reason: observation.failureReason,
    };
  }
  return answered;
});

/** The recorded findings of one item in one attempt, in the order of the report's lists. */
const recordedFindings = Effect.fn('ProblemReads.recorded')(function* recordedFindings(
  transaction: ScopedTransactionExecutor,
  attemptId: string,
  itemKey: string,
) {
  const rows = yield* transaction
    .select({ detail: attemptItems.detail, list: attemptItems.list, reason: attemptItems.reason })
    .from(attemptItems)
    .where(
      and(
        eq(attemptItems.tenantId, transaction.scope.tenantId),
        eq(attemptItems.attemptId, attemptId),
        eq(attemptItems.itemKey, itemKey),
        isNotNull(attemptItems.effect),
      ),
    )
    .orderBy(attemptItems.position)
    .pipe(withLifecyclePersistenceFailure);
  return FINDING_LISTS.flatMap(([list]) =>
    rows.flatMap((row) =>
      row.list === list
        ? [findingOf({ detail: row.detail ?? undefined, key: itemKey, list, reason: row.reason ?? '' })]
        : [],
    ),
  );
});

/** What became of one item since the pass before. */
const itemChange = Effect.fn('ProblemReads.change')(function* itemChange(
  transaction: ScopedTransactionExecutor,
  targetId: string,
  observation: AttemptObservation,
  itemKey: string,
) {
  const compared = yield* comparedPass(transaction, targetId, observation);
  if (Option.isNone(compared)) {
    return Option.none();
  }
  const { newest, rows } = compared.value;
  const [row] = yield* transaction
    .select({ change: attemptItems.change })
    .from(attemptItems)
    .where(and(rows, eq(attemptItems.itemKey, itemKey)))
    .limit(1)
    .pipe(withLifecyclePersistenceFailure);
  return row === undefined ? Option.none() : Option.some(yield* decodeItemChange(newest ? row.change : 'UNVERIFIED'));
});

/** Whether the file of the published revision lists the item; absent when what it lists was not recorded. */
const listedInPublished = Effect.fn('ProblemReads.published')(function* listedInPublished(
  transaction: ScopedTransactionExecutor,
  revisionId: string,
  itemKey: string,
) {
  const [recorded] = yield* transaction
    .select({
      items: count(),
      own: sql<number>`count(*) filter (where ${attemptItems.itemKey} = ${itemKey})`.mapWith(Number),
    })
    .from(publicationRevisions)
    .innerJoin(
      attemptItems,
      and(
        eq(attemptItems.tenantId, publicationRevisions.tenantId),
        eq(attemptItems.attemptId, publicationRevisions.attemptId),
        eq(attemptItems.list, 'listed'),
      ),
    )
    .where(and(eq(publicationRevisions.tenantId, transaction.scope.tenantId), eq(publicationRevisions.id, revisionId)))
    .pipe(withLifecyclePersistenceFailure);
  return recorded === undefined || recorded.items === 0 ? undefined : recorded.own > 0;
});

/** Whether the item is an offer of one explicit Product Configuration, which the Tenant has to select. */
const needsSelection = (item: typeof ItemExplanationRequestContract.Type.item): boolean =>
  Predicate.isTagged(item, 'OfferItem') && item.selection.configurationRevisionId !== undefined;

export const itemExplanation = Effect.fn('ProblemReads.item')(function* itemExplanation(
  transaction: ScopedTransactionExecutor,
  { item, targetId }: typeof ItemExplanationRequestContract.Type,
) {
  const { tenantId } = transaction.scope;
  yield* holdTarget(transaction, targetId);
  const { summary, target } = yield* readTarget(transaction, targetId);
  const itemKey = itemIdentityKey(item);
  const [entries, [published], observation] = yield* Effect.all(
    [
      transaction
        .select({
          kind: configurationEntries.kind,
          subjectKey: configurationEntries.subjectKey,
          value: configurationEntries.value,
        })
        .from(configurationEntries)
        .where(
          and(
            activeEntries(tenantId, targetId),
            or(
              eq(configurationEntries.subjectKey, itemKey),
              and(
                eq(configurationEntries.kind, 'EXCLUSION'),
                eq(configurationEntries.subjectKey, selectionPartOfKey(itemKey)),
              ),
            ),
          ),
        )
        .pipe(withLifecyclePersistenceFailure),
      transaction
        .select({ issuedAt: publishedRevisions.switchedAt, revisionId: publishedRevisions.revisionId })
        .from(publishedRevisions)
        .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, targetId)))
        .pipe(withLifecyclePersistenceFailure),
      observeLatestAttempt(transaction, target),
    ],
    { concurrency: 1 },
  );
  const recordedKey = storableText(itemKey);
  const { attemptId } = observation.coverage;
  const findings = standingFindings(
    attemptId === undefined ? [] : yield* recordedFindings(transaction, attemptId, recordedKey),
    // The rows name the item as it was stored, so the rules are matched under that name.
    entries.map(({ kind }) => ({
      kind,
      subjectKey: kind === 'EXCLUSION' ? selectionPartOfKey(recordedKey) : recordedKey,
    })),
  );
  const change = yield* itemChange(transaction, targetId, observation, recordedKey);
  const inPublishedRevision =
    published === undefined ? undefined : yield* listedInPublished(transaction, published.revisionId, recordedKey);
  const excluded = entries.some(({ kind }) => kind === 'EXCLUSION');
  const conclude = () => {
    if (summary.intent.state !== 'ACTIVE' || published === undefined) {
      return 'NOTHING_PUBLISHED' as const;
    }
    if (excluded) {
      return 'EXCLUDED_BY_TENANT' as const;
    }
    // What an older attempt found is shown with its coverage and concludes nothing about the item now.
    if (observation.coverage.basis === 'SUPERSEDED') {
      return 'AWAITING_REFRESH' as const;
    }
    return findings.some(({ effect }) => effect === 'HELD_BACK')
      ? ('HELD_BACK_IN_LATEST_ATTEMPT' as const)
      : ('NOT_DETERMINED' as const);
  };
  const explanation = {
    conclusion: conclude(),
    coverage: observation.coverage,
    excludedByTenant: excluded,
    findings: findings.map((finding) => {
      const found = { effect: finding.effect, guidance: findingGuidance(finding), reason: finding.reason };
      return finding.detail === undefined ? found : { ...found, detail: finding.detail };
    }),
    itemKey: ItemKeySchema.make(itemKey),
    targetId: summary.targetId,
  };
  const selected = needsSelection(item)
    ? {
        ...explanation,
        configurationSelected: entries.some(({ kind }) => kind === 'PRODUCT_CONFIGURATION_SELECTION'),
      }
    : explanation;
  const override = Option.flatMap(
    Option.fromNullishOr(entries.find(({ kind }) => kind === 'OFFER_OVERRIDE')),
    ({ value }) => Schema.decodeUnknownOption(OfferOverrideValueSchema)(value),
  );
  const categorized = Option.match(override, {
    onNone: () => selected,
    onSome: ({ recipientCategory }) => ({ ...selected, recipientCategoryOverride: recipientCategory }),
  });
  const compared = Option.match(change, {
    onNone: () => categorized,
    onSome: (stated) => ({ ...categorized, change: stated }),
  });
  if (published === undefined) {
    return compared;
  }
  const issued = {
    ...compared,
    publishedRevision: {
      issuedAt: DateTime.fromDateUnsafe(published.issuedAt),
      revisionId: PublicationRevisionIdSchema.make(published.revisionId),
    },
  };
  return inPublishedRevision === undefined ? issued : { ...issued, inPublishedRevision };
});
