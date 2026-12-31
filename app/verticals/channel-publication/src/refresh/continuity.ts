import { trustedNow } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Match, Predicate, Schema } from 'effect';

import {
  invalidations,
  publicationRevisions,
  publicationTargets,
  publishedRevisions,
  revisionEvidence,
  sourceEvidence,
} from '../database/schema.ts';
import { OwnerKeySchema } from '../domain/context.ts';
import type { OwnerKey } from '../domain/context.ts';
import { decideOutput } from '../eligibility/continuity.ts';
import type { Situation } from '../eligibility/outcome-matrix.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { StageResult } from '../lifecycle/staging.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';
import { isWithdrawnByOwner } from '../operations/problem-findings.ts';

/*
 * What a build that could not replace the published revision does to it (#1724, #1740). The previous revision keeps
 * being issued only while every statement it was built from still carries an owner bound that has not passed, and no
 * known loss of disclosure binds it; no age is invented as a bound. Otherwise issuing it stops: a known invalidation
 * of the target, so the address answers "temporarily not issued" until a later attempt builds a valid set.
 */

type NotStaged = Extract<StageResult, { readonly _tag: 'NotStaged' }>;

/** Stop serving the current issue under the target lock. The next build must see this invalidation. */
export const stopIssuing = Effect.fn('Refresh.stopIssuing')(function* stopIssuing(
  transaction: LifecycleTransaction,
  input: {
    readonly invalidationSequence: number;
    readonly occasion: string;
    readonly subjectKey: string;
    readonly targetId: string;
  },
) {
  yield* transaction.insert(invalidations).values({
    businessIntentKey: `continuity:${input.occasion}`,
    observedAt: DateTime.toDate(yield* trustedNow.pipe(Effect.orDie)),
    reason: 'REVALIDATION',
    sequence: input.invalidationSequence + 1,
    subjectKey: input.subjectKey,
    targetId: input.targetId,
    tenantId: transaction.scope.tenantId,
  });
}, withLifecyclePersistenceFailure);

/**
 * The situation a failed attempt left the output in. A builder does not name the owner that failed, so an owner that
 * forbids a held copy (Content) is assumed to be the one whenever the previous revision rests on it.
 */
export const situationOf = (
  {
    reason,
    report,
    reportTruncated,
    withdrawsPublished,
  }: Pick<NotStaged, 'reason' | 'report' | 'reportTruncated' | 'withdrawsPublished'>,
  previousOwners: ReadonlySet<OwnerKey>,
): Situation => {
  if (withdrawsPublished === true) {
    return { _tag: 'OwnerWithdrawal' };
  }
  const failing = previousOwners.has('CONTENT') ? ('CONTENT' as const) : ('CATALOG' as const);
  return Match.value(reason).pipe(
    Match.withReturnType<Situation>(),
    Match.when('OWNER_REFUSED_CONTEXT', () => ({ _tag: 'OwnerRefusedContext' })),
    Match.when('CONTEXT_NOT_VERIFIED', () => ({ _tag: 'Indeterminate', owner: 'STOREFRONT_REGISTRY' })),
    Match.when('ALL_OFFERS_WITHHELD', () => {
      // A report that does not state every withheld offer may leave out a withdrawal, so one is assumed.
      const unstated = report === undefined || (reportTruncated ?? 0) > 0 || (report.omitted?.withheld ?? 0) > 0;
      return unstated || (report.withheld ?? []).some(isWithdrawnByOwner)
        ? { _tag: 'OwnerWithdrawal' }
        : { _tag: 'Indeterminate', owner: failing };
    }),
    Match.whenOr('ELIGIBLE_SET_NOT_ESTABLISHED', 'COMPLETENESS_NOT_ESTABLISHED', () => ({
      _tag: 'IncompleteInventory',
      owner: failing,
    })),
    Match.orElse(() => ({ _tag: 'Indeterminate', owner: failing })),
  );
};

/**
 * Applies the continuity rule after an attempt that ended without a candidate, inside the transaction that holds the
 * target. Answers whether the published revision keeps being issued, or that there was none left to decide about.
 */
export const applyContinuity = Effect.fn('Refresh.continuity')(function* applyContinuity(
  transaction: LifecycleTransaction,
  /** `occasion` names what ended without a candidate: an attempt, or an admission that never led to one. */
  input: { readonly occasion: string; readonly staged: NotStaged; readonly targetId: string },
) {
  const { tenantId } = transaction.scope;
  const { occasion, staged, targetId } = input;
  if (staged.publishedRevision === 'ENDED' || staged.reason === 'ATTEMPT_SUPERSEDED') {
    return 'NOTHING_TO_DECIDE' as const;
  }
  const [published] = yield* transaction
    .select({
      invalidationSequence: publicationTargets.invalidationSequence,
      invalidationSequenceSeen: publicationRevisions.invalidationSequenceSeen,
      revisionId: publishedRevisions.revisionId,
    })
    .from(publishedRevisions)
    .innerJoin(
      publicationRevisions,
      and(
        eq(publicationRevisions.tenantId, publishedRevisions.tenantId),
        eq(publicationRevisions.id, publishedRevisions.revisionId),
      ),
    )
    .innerJoin(
      publicationTargets,
      and(
        eq(publicationTargets.tenantId, publishedRevisions.tenantId),
        eq(publicationTargets.id, publishedRevisions.targetId),
      ),
    )
    .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, targetId)));
  if (published === undefined) {
    return 'NOTHING_TO_DECIDE' as const;
  }
  const rows = yield* transaction
    .select({
      contractVersion: sourceEvidence.contractVersion,
      observedAt: sourceEvidence.observedAt,
      owner: sourceEvidence.owner,
      reference: sourceEvidence.reference,
      validUntil: sourceEvidence.validUntil,
    })
    .from(revisionEvidence)
    .innerJoin(
      sourceEvidence,
      and(eq(sourceEvidence.tenantId, revisionEvidence.tenantId), eq(sourceEvidence.id, revisionEvidence.evidenceId)),
    )
    .where(and(eq(revisionEvidence.tenantId, tenantId), eq(revisionEvidence.revisionId, published.revisionId)));
  const evidence = yield* Effect.forEach(
    rows,
    ({ contractVersion, observedAt, owner, reference, validUntil }) =>
      // The table admits only known owners; anything else is a defect, never a statement to rely on.
      Schema.decodeUnknownEffect(OwnerKeySchema)(owner).pipe(
        Effect.orDie,
        Effect.map((known) => {
          const statement = {
            contractVersion,
            observedAt: DateTime.fromDateUnsafe(observedAt),
            owner: known,
            reference,
          };
          return validUntil === null ? statement : { ...statement, validUntil: DateTime.fromDateUnsafe(validUntil) };
        }),
      ),
    { concurrency: 1 },
  );
  const knownInvalidation = published.invalidationSequenceSeen < published.invalidationSequence;
  const decision = decideOutput({
    now: yield* trustedNow.pipe(Effect.orDie),
    partialInterpretation: 'NOT_PROVEN',
    previous: { evidence, knownInvalidation },
    situation: situationOf(staged, new Set(evidence.map(({ owner }) => owner))),
  });
  if (!Predicate.isTagged(decision, 'StopIssuing')) {
    return 'KEPT' as const;
  }
  if (!knownInvalidation) {
    yield* stopIssuing(transaction, {
      invalidationSequence: published.invalidationSequence,
      occasion,
      subjectKey: decision.reason,
      targetId,
    });
  }
  return 'STOPPED' as const;
}, withLifecyclePersistenceFailure);
