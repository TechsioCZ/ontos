import { and, desc, eq, inArray, ne, notInArray, or, sql } from 'drizzle-orm';
import { Array as Arr, Effect } from 'effect';

import { variantPartOfKey } from '../domain/items.ts';
import { attemptItems, generationAttempts, publicationRevisions, publishedRevisions } from '../database/schema.ts';
import { guidanceOf } from '../operations/guidance.ts';
import { findingOf, FINDING_LISTS } from '../operations/problem-findings.ts';
import type { Finding } from '../operations/problem-findings.ts';
import type { BuildReport, ItemRecords } from '../ports/output-builder.ts';
import { operatorSafeText, storableText } from './diagnostics.ts';
import { withLifecyclePersistenceFailure } from './persistence-failure.ts';
import type { LifecycleTransaction } from './transaction.ts';

/*
 * The per-item record of an attempt (#1742, #1739): every item a build named or listed, so the operator can page through
 * all of them, and what became of each item of the pass before. Only a pass over the whole set that states what it lists
 * compares: an item it no longer lists is ended, or unverified when nothing confirms why, and an unverified one stays in
 * the baseline until it is listed again or confirmed gone. An incomplete or lost pass compares nothing, so it never makes
 * an item look ended, and the last comparable pass stays the baseline of the next one.
 */

/** The stops that are reached only after the whole set was judged, so their record speaks for all of it. */
export const JUDGED_WHOLE_SET = ['ALL_OFFERS_WITHHELD', 'NO_ELIGIBLE_ITEMS'] as const;

const ROWS_PER_INSERT = 1000;

/** The rows of a pass that the next one compares with: what it listed, and what nothing has confirmed gone. */
export const BASELINE_ROWS = or(eq(attemptItems.list, 'listed'), eq(attemptItems.change, 'UNVERIFIED'));

/** The newest attempt that judged the whole set and states its whole per-item record, other than `except`. */
export const comparedAttemptOf = Effect.fn('ItemRecords.comparedAttempt')(function* comparedAttemptOf(
  transaction: Pick<LifecycleTransaction, 'scope' | 'select'>,
  targetId: string,
  except?: string,
) {
  const [compared] = yield* transaction
    .select({ id: generationAttempts.id })
    .from(generationAttempts)
    .where(
      and(
        eq(generationAttempts.tenantId, transaction.scope.tenantId),
        eq(generationAttempts.targetId, targetId),
        except === undefined ? undefined : ne(generationAttempts.id, except),
        // What a builder did not state says nothing about an item, so such an attempt is never compared with.
        sql`coalesce(${generationAttempts.buildReport}, ${generationAttempts.failureDetail}) ->> 'itemsListed' = 'true'`,
        or(
          eq(generationAttempts.state, 'COMPLETED'),
          and(
            eq(generationAttempts.state, 'FAILED'),
            inArray(sql`split_part(${generationAttempts.failureReason}, ':', 1)`, [...JUDGED_WHOLE_SET]),
          ),
        ),
      ),
    )
    .orderBy(desc(generationAttempts.generationSequence))
    .limit(1)
    .pipe(withLifecyclePersistenceFailure);
  return compared?.id;
});

/** The record of a build that states no whole one: the entries its stored report kept, and nothing as listed. */
export const recordsOfReport = (report: BuildReport | undefined): ItemRecords => ({
  findings: FINDING_LISTS.flatMap(([list]) => (report?.[list] ?? []).map((note) => ({ ...note, list }))),
  listed: [],
});

/** Whether everything that keeps an item out is something no owner confirmed, so the item did not verifiably end. */
const unconfirmed = (findings: readonly Finding[]): boolean =>
  findings.length > 0 && findings.every(({ fact, reason }) => guidanceOf(reason, fact).certainty === 'UNVERIFIED');

/** A build's entries as findings, in storable text. */
const findingsOfRecords = (records: ItemRecords): readonly Finding[] =>
  records.findings.map(({ detail, key, list, reason }) => {
    const note = { key: storableText(key), list, reason: storableText(reason) };
    return findingOf(detail === undefined ? note : { ...note, detail: storableText(operatorSafeText(detail)) });
  });

/** The findings that keep an item out: those on its own key, else those on the Variant its offer key names. */
const keepingOut = (findings: readonly Finding[]) => {
  const heldBack = Map.groupBy(
    findings.filter(({ effect }) => effect === 'HELD_BACK'),
    ({ itemKey }) => itemKey,
  );
  return (itemKey: string) => heldBack.get(itemKey) ?? heldBack.get(variantPartOfKey(itemKey)) ?? [];
};

/**
 * What a build leaves in doubt of the published items it does not list (#1724): those nothing confirms gone, and whether
 * any other left the list, which is a confirmed removal that no doubt about its neighbours may keep public.
 */
export const droppedFrom = (publishedKeys: readonly string[], records: ItemRecords) => {
  const present = new Set(records.listed.map(({ key }) => storableText(key)));
  const findingsOn = keepingOut(findingsOfRecords(records));
  const dropped = publishedKeys.filter((key) => !present.has(key));
  const unverified = dropped.filter((key) => unconfirmed(findingsOn(key)));
  return { unverified, withdrawn: dropped.length > unverified.length };
};

/** The listed and ended items of a pass, each with what became of it since the baseline. */
const comparisonOf = (
  listed: ItemRecords['listed'],
  findings: readonly Finding[],
  baseline: ReadonlyMap<string, string | null>,
) => {
  const present = new Set(listed.map(({ key }) => storableText(key)));
  const findingsOn = keepingOut(findings);
  const changeOf = (key: string, digest: string) => {
    if (!baseline.has(key)) {
      return 'NEW';
    }
    return baseline.get(key) === digest ? 'UNCHANGED' : 'CHANGED';
  };
  return [
    ...listed.map(({ digest, key }) => {
      const itemKey = storableText(key);
      return { change: changeOf(itemKey, digest), digest, itemKey, list: 'listed' };
    }),
    ...[...baseline].flatMap(([itemKey, digest]) => {
      if (present.has(itemKey)) {
        return [];
      }
      // An unverified item keeps its digest, so the pass that lists it again can still tell whether it changed.
      return unconfirmed(findingsOn(itemKey))
        ? [{ change: 'UNVERIFIED', digest, itemKey, list: 'ended' }]
        : [{ change: 'ENDED', itemKey, list: 'ended' }];
    }),
  ];
};

export interface AttemptRecord {
  readonly attemptId: string;
  /** Whether the pass judged the whole set, so that what it does not list can be told from what it did not see. */
  readonly comparable: boolean;
  readonly records: ItemRecords;
  readonly targetId: string;
}

/**
 * Writes the record of one attempt and removes the rows no Read compares any more: what stays is this attempt, the
 * attempt of the published revision and, after a pass that compares nothing, the baseline. The caller holds the target.
 */
export const recordAttemptItems = Effect.fn('ItemRecords.record')(function* recordAttemptItems(
  transaction: LifecycleTransaction,
  { attemptId, comparable, records, targetId }: AttemptRecord,
) {
  const { tenantId } = transaction.scope;
  const compared = yield* comparedAttemptOf(transaction, targetId, attemptId);
  const before =
    comparable && compared !== undefined
      ? yield* transaction
          .select({ digest: attemptItems.digest, itemKey: attemptItems.itemKey })
          .from(attemptItems)
          .where(and(eq(attemptItems.tenantId, tenantId), eq(attemptItems.attemptId, compared), BASELINE_ROWS))
          .pipe(withLifecyclePersistenceFailure)
      : [];
  const findings = findingsOfRecords(records);
  const rows = [
    ...comparisonOf(records.listed, findings, new Map(before.map(({ digest, itemKey }) => [itemKey, digest]))),
    ...findings.map(({ detail, effect, fact, itemKey, list, reason }) => ({
      detail: detail ?? null,
      effect,
      fact: fact ?? null,
      itemKey,
      list,
      reason,
    })),
  ].map((row, position) => ({ ...row, attemptId, position, targetId, tenantId }));
  yield* Effect.forEach(
    Arr.chunksOf(rows, ROWS_PER_INSERT),
    (batch) => transaction.insert(attemptItems).values(batch).pipe(withLifecyclePersistenceFailure),
    { concurrency: 1, discard: true },
  );
  const [published] = yield* transaction
    .select({ attemptId: publicationRevisions.attemptId })
    .from(publishedRevisions)
    .innerJoin(
      publicationRevisions,
      and(
        eq(publicationRevisions.tenantId, publishedRevisions.tenantId),
        eq(publicationRevisions.id, publishedRevisions.revisionId),
      ),
    )
    .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, targetId)))
    .pipe(withLifecyclePersistenceFailure);
  const kept = [attemptId, published?.attemptId, comparable ? undefined : compared].filter((id) => id !== undefined);
  yield* transaction
    .delete(attemptItems)
    .where(
      and(
        eq(attemptItems.tenantId, tenantId),
        eq(attemptItems.targetId, targetId),
        notInArray(attemptItems.attemptId, kept),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);
});
