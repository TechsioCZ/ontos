import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, desc, eq, exists, gt, inArray, notInArray } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import { FailureDetailSchema } from '../../shared/diagnostic-contracts.ts';
import { attemptItems, generationAttempts, invalidations } from '../database/schema.ts';
import { GenerationAttemptIdSchema } from '../domain/identifiers.ts';
import { JUDGED_WHOLE_SET } from '../lifecycle/item-records.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { BuildReport, ReportOmitted } from '../ports/output-builder.ts';
import { ownInvalidationKeys } from '../refresh/policy.ts';
import type { TargetRow } from './target-store.ts';

/*
 * What the newest finished attempt of a target recorded about its items (#1742). A report that left entries out which no
 * per-item record holds, or a build that stopped before the whole set was judged, gives lower bounds only; an attempt
 * that kept no report gives nothing, which is not the same as no problem. An attempt that is older than the target's
 * epoch, configuration or an invalidation says what was true then, and is marked so.
 */

/** `failure_reason` is `REASON:code`; the reason is the part a meaning is kept for. */
export const reasonOf = (failureReason: string): string => failureReason.split(':', 1)[0] ?? failureReason;

export const decodeFailureDetail = (detail: Schema.JsonObject | null) =>
  detail === null ? Option.none() : Schema.decodeUnknownOption(FailureDetailSchema)(detail);

const omittedIn = (omitted: ReportOmitted | undefined, list: keyof ReportOmitted): number => omitted?.[list] ?? 0;

type GenerationAttemptId = typeof GenerationAttemptIdSchema.Type;

export interface AttemptObservation {
  readonly coverage: {
    readonly activationEpoch?: number;
    readonly attemptId?: GenerationAttemptId;
    readonly attemptState?: string;
    readonly basis?: 'CURRENT' | 'SUPERSEDED';
    readonly configurationVersion?: number;
    readonly observedAt?: DateTime.Utc;
    readonly state: 'NOT_ATTEMPTED' | 'NOT_RECORDED' | 'PARTIAL' | 'RECORDED';
  };
  /** What the builder said of the stop, as stored. */
  readonly failureDetail?: string;
  readonly failureReason?: string;
  /** How many entries of a list are neither in the report nor in the per-item record. */
  readonly omitted: (list: keyof ReportOmitted) => number;
  readonly report?: BuildReport;
  /** Whether the build judged the whole set before the attempt ended. */
  readonly wholeSetJudged: boolean;
}

/**
 * Whether the attempt still speaks for the target as it is now. The invalidations an attempt records about its own
 * result do not supersede it.
 */
const basisOf = Effect.fn('AttemptObservation.basis')(function* basisOf(
  transaction: ScopedTransactionExecutor,
  target: TargetRow,
  attempt: typeof generationAttempts.$inferSelect,
) {
  if (
    target.intentState !== 'ACTIVE' ||
    target.activationEpoch !== attempt.activationEpoch ||
    target.currentConfigurationVersion !== attempt.configurationVersion
  ) {
    return 'SUPERSEDED' as const;
  }
  const [unseen] = yield* transaction
    .select({ sequence: invalidations.sequence })
    .from(invalidations)
    .where(
      and(
        eq(invalidations.tenantId, transaction.scope.tenantId),
        eq(invalidations.targetId, target.id),
        gt(invalidations.sequence, attempt.invalidationSequenceSeen),
        notInArray(invalidations.businessIntentKey, ownInvalidationKeys(attempt.id)),
      ),
    )
    .limit(1)
    .pipe(withLifecyclePersistenceFailure);
  return unseen === undefined ? ('CURRENT' as const) : ('SUPERSEDED' as const);
});

export const observeLatestAttempt = Effect.fn('AttemptObservation.latest')(function* observe(
  transaction: ScopedTransactionExecutor,
  target: TargetRow,
) {
  const itemRows = transaction
    .select({ itemKey: attemptItems.itemKey })
    .from(attemptItems)
    .where(
      and(eq(attemptItems.tenantId, transaction.scope.tenantId), eq(attemptItems.attemptId, generationAttempts.id)),
    );
  const [latest] = yield* transaction
    .select({ attempt: generationAttempts, rowsKept: exists(itemRows).mapWith(Boolean) })
    .from(generationAttempts)
    .where(
      and(
        eq(generationAttempts.tenantId, transaction.scope.tenantId),
        eq(generationAttempts.targetId, target.id),
        inArray(generationAttempts.state, ['COMPLETED', 'FAILED']),
      ),
    )
    .orderBy(desc(generationAttempts.generationSequence))
    .limit(1)
    .pipe(withLifecyclePersistenceFailure);
  if (latest === undefined) {
    const nothing: AttemptObservation = {
      coverage: { state: 'NOT_ATTEMPTED' },
      omitted: () => 0,
      wholeSetJudged: false,
    };
    return nothing;
  }
  const { attempt, rowsKept } = latest;
  const observed = {
    activationEpoch: attempt.activationEpoch,
    attemptId: GenerationAttemptIdSchema.make(attempt.id),
    attemptState: attempt.state,
    basis: yield* basisOf(transaction, target, attempt),
    configurationVersion: attempt.configurationVersion,
    observedAt: DateTime.fromDateUnsafe(attempt.finishedAt ?? attempt.startedAt),
  };
  const failureReason = attempt.failureReason ?? undefined;
  // A completed attempt keeps the report of the build it staged, an ended one the report next to its reason.
  const stored = attempt.state === 'COMPLETED' ? attempt.buildReport : attempt.failureDetail;
  const detail = Option.getOrUndefined(decodeFailureDetail(stored));
  const report = detail?.report;
  // What the attempt stored about its rows holds only while they are kept: they are removed by a later record.
  const itemsListed = rowsKept && detail?.itemsListed === true;
  const wholeSetJudged =
    attempt.state === 'COMPLETED' ||
    (failureReason !== undefined && JUDGED_WHOLE_SET.some((whole) => whole === reasonOf(failureReason)));
  const omitted = (list: keyof ReportOmitted) => (itemsListed ? 0 : omittedIn(report?.omitted, list));
  const whole = report !== undefined && (itemsListed || report.omitted === undefined) && wholeSetJudged;
  const recorded = whole ? ('RECORDED' as const) : ('PARTIAL' as const);
  const state = report === undefined ? ('NOT_RECORDED' as const) : recorded;
  const observation: AttemptObservation = { coverage: { ...observed, state }, omitted, wholeSetJudged };
  const reasoned = failureReason === undefined ? observation : { ...observation, failureReason };
  const failed = detail?.detail === undefined ? reasoned : { ...reasoned, failureDetail: detail.detail };
  return report === undefined ? failed : { ...failed, report };
});
