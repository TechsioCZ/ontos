import { trustedNow } from '@app/core-runtime';
import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import { DateTime, Effect, Exit, Match, Option, Predicate } from 'effect';

import {
  generationAttempts,
  publicationRevisions,
  publishedRevisions,
  refreshIntents,
  refreshSchedules,
} from '../database/schema.ts';
import type { ContextEvidence } from '../domain/context.ts';
import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  GenerationAttemptIdSchema,
  InvalidationSequenceSchema,
  PublicationRevisionIdSchema,
  PublicationTargetIdSchema,
  PublicationTenantIdSchema,
} from '../domain/identifiers.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { stagingOver } from '../lifecycle/staging.ts';
import type { StageResult } from '../lifecycle/staging.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';
import { observeDeclaredContext } from '../operations/context-verification.ts';
import { contextOfTarget, lockTarget, publishedRevisionOf } from '../operations/target-store.ts';
import { OutputBuilders } from '../ports/output-builder.ts';
import type { BuildOutcome } from '../ports/output-builder.ts';
import { StorefrontContextPort } from '../ports/storefront-context.ts';
import { settled } from './contained.ts';
import { applyContinuity, stopIssuing } from './continuity.ts';
import { FeedStateTenant } from './feed-state.ts';
import { incrementally } from './incremental.ts';
import { bringRefreshForward } from './owner-admission.ts';
import { ATTEMPT_LEASE_MS, FAILURES_COUNTED, retryDelayOf } from './policy.ts';
import { RestoreHold } from './restore-hold.ts';
import { RefreshSystemActions } from './system-actions.ts';
import { revisionBuilderWorkload } from './system-workloads.ts';

/*
 * One build of a target (#1739): claim an attempt in one short transaction, verify the context and build outside
 * any transaction, then stage, verify the context once more, switch and answer the requests. Every pass reads the
 * whole owner inventory and builds a whole document; only owner answers attested unchanged are taken over
 * (`incremental.ts`). A request is answered only by an attempt that started after
 * it, so a statement that arrives while a build runs stays open for the next pass.
 *
 * The builder acts as the module's revision-builder system workload: without its enrollment nothing is read, and the
 * staged candidate is issued only by the registered `issue-revision` Action, in that Action's own transaction. A build
 * that could not be completed, whether it reported why, ended with a defect or vanished with its worker, takes the same
 * continuity decision (#1740) and is tried again after a short, growing wait (#1741).
 */

/** Runs one phase of the worker in its own Tenant transaction, under whatever authority the caller verifies for it. */
export type TenantPhase<Failure, Requirements> = <Value, PhaseFailure, PhaseRequirements>(
  phase: (transaction: LifecycleTransaction) => Effect.Effect<Value, PhaseFailure, PhaseRequirements>,
) => Effect.Effect<Value, Failure | PhaseFailure, PhaseRequirements | Requirements>;

export interface BuildRun {
  /** The activation epoch the request was made for. */
  readonly activationEpoch: number;
  /** Who holds the attempt: one delivery of one message. */
  readonly leaseHolder: string;
  readonly targetId: string;
  readonly tenantId: string;
}

export type BuildRunResult =
  | { readonly outcome: 'BUSY' | 'HELD_RESTORE' | 'NOTHING_REQUESTED' | 'STALE' | 'SUPERSEDED' }
  /** The revision-builder workload is not admitted: the requests stay open and nothing is switched. */
  | { readonly outcome: 'NOT_AUTHORIZED' }
  | { readonly outcome: 'ISSUED'; readonly revisionId: string }
  | { readonly outcome: 'CANDIDATE_KEPT'; readonly reasons: readonly string[]; readonly revisionId: string }
  | { readonly outcome: 'NOT_STAGED'; readonly reason: string };

/** The stops that say nothing about the items, so a short retry can end them. */
const TRANSIENT: ReadonlySet<string> = new Set([
  'COMPLETENESS_NOT_ESTABLISHED',
  'CONTEXT_NOT_VERIFIED',
  'ELIGIBLE_SET_NOT_ESTABLISHED',
  'MANDATORY_FACT_UNVERIFIABLE',
]);

/** Switch refusals that say the candidate was overtaken, not that the request cannot be met. */
const OVERTAKEN: ReadonlySet<string> = new Set([
  'CONFIGURATION_SUPERSEDED',
  'INVALIDATED_AFTER_EVIDENCE',
  'OLDER_THAN_PUBLISHED',
  'PUBLISHED_REVISION_CHANGED',
]);

const answerIntents = (
  transaction: LifecycleTransaction,
  intentIds: readonly string[],
  answer: { readonly state: 'REJECTED' } | { readonly satisfiedByAttemptId: string; readonly state: 'SATISFIED' },
) =>
  intentIds.length === 0
    ? Effect.void
    : transaction
        .update(refreshIntents)
        .set({ ...answer, resolvedAt: sql`now()` })
        .where(
          and(
            eq(refreshIntents.tenantId, transaction.scope.tenantId),
            inArray(refreshIntents.id, [...intentIds]),
            eq(refreshIntents.state, 'REQUESTED'),
          ),
        )
        .pipe(withLifecyclePersistenceFailure, Effect.asVoid);

const openIntentsOf = (transaction: LifecycleTransaction, targetId: string, epoch: number) =>
  transaction
    .select({ id: refreshIntents.id, requestedAt: refreshIntents.requestedAt })
    .from(refreshIntents)
    .where(
      and(
        eq(refreshIntents.tenantId, transaction.scope.tenantId),
        eq(refreshIntents.targetId, targetId),
        lte(refreshIntents.activationEpoch, epoch),
        eq(refreshIntents.state, 'REQUESTED'),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);

const idsOf = (intents: readonly { readonly id: string }[]) => intents.map(({ id }) => id);

/**
 * Answers the requests the published revision already meets: its attempt started after them. A worker lost between the
 * issuance and its answer left them open, so the effect is established before anything is built again. Answers the
 * requests that are still open.
 */
const answerMetIntents = Effect.fn('Refresh.answerMetIntents')(function* answerMetIntents(
  transaction: LifecycleTransaction,
  targetId: string,
  epoch: number,
) {
  const { tenantId } = transaction.scope;
  const { open, published } = yield* Effect.all(
    {
      open: openIntentsOf(transaction, targetId, epoch),
      published: transaction
        .select({ attemptId: generationAttempts.id, startedAt: generationAttempts.startedAt })
        .from(publishedRevisions)
        .innerJoin(
          publicationRevisions,
          and(
            eq(publicationRevisions.tenantId, publishedRevisions.tenantId),
            eq(publicationRevisions.id, publishedRevisions.revisionId),
          ),
        )
        .innerJoin(
          generationAttempts,
          and(
            eq(generationAttempts.tenantId, publicationRevisions.tenantId),
            eq(generationAttempts.id, publicationRevisions.attemptId),
          ),
        )
        .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, targetId)))
        .pipe(withLifecyclePersistenceFailure),
    },
    { concurrency: 1 },
  );
  const [issued] = published;
  if (issued === undefined) {
    return open;
  }
  const met = open.filter(({ requestedAt }) => requestedAt < issued.startedAt);
  yield* answerIntents(transaction, idsOf(met), { satisfiedByAttemptId: issued.attemptId, state: 'SATISFIED' });
  return open.filter(({ requestedAt }) => requestedAt >= issued.startedAt);
});

/**
 * Ends an attempt whose worker is gone: its lease is taken, and what a failed build does to the published revision is
 * decided for it too, so a build that keeps dying never leaves an unbounded revision issued.
 */
const abandonAttempt = Effect.fn('Refresh.abandonAttempt')(function* abandonAttempt(
  transaction: LifecycleTransaction,
  { fencingToken, id, targetId }: typeof generationAttempts.$inferSelect,
) {
  yield* transaction
    .update(generationAttempts)
    .set({ failureReason: 'LEASE_EXPIRED', fencingToken: fencingToken + 1, finishedAt: sql`now()`, state: 'FAILED' })
    .where(and(eq(generationAttempts.tenantId, transaction.scope.tenantId), eq(generationAttempts.id, id)))
    .pipe(withLifecyclePersistenceFailure);
  yield* applyContinuity(transaction, {
    occasion: id,
    staged: { _tag: 'NotStaged', reason: 'MANDATORY_FACT_UNVERIFIABLE' },
    targetId,
  });
});

/** Claims the one attempt in flight of the target, or says why there is nothing to build now. */
const claimAttempt = (run: BuildRun) =>
  Effect.fn('Refresh.claimAttempt')(function* claimInTransaction(transaction: LifecycleTransaction) {
    const { tenantId } = transaction.scope;
    let target = yield* lockTarget(transaction, run.targetId);
    if (target.intentState !== 'ACTIVE' || target.activationEpoch !== run.activationEpoch) {
      // The request of an earlier epoch is over: a new activation asks on its own.
      yield* answerIntents(transaction, idsOf(yield* openIntentsOf(transaction, target.id, run.activationEpoch)), {
        state: 'REJECTED',
      });
      return { outcome: 'STALE' } as const;
    }
    const intentIds = idsOf(yield* answerMetIntents(transaction, target.id, target.activationEpoch));
    if (intentIds.length === 0) {
      return { outcome: 'NOTHING_REQUESTED' } as const;
    }
    const inFlightWhere = and(
      eq(generationAttempts.tenantId, tenantId),
      eq(generationAttempts.targetId, target.id),
      inArray(generationAttempts.state, ['RUNNING', 'UNKNOWN']),
    );
    const [inFlight] = yield* transaction.select().from(generationAttempts).where(inFlightWhere).for('no key update');
    const now = yield* trustedNow.pipe(Effect.orDie);
    if (inFlight !== undefined) {
      if (
        inFlight.state === 'RUNNING' &&
        inFlight.leaseHolder !== run.leaseHolder &&
        inFlight.leaseExpiresAt.getTime() > DateTime.toEpochMillis(now)
      ) {
        return { outcome: 'BUSY' } as const;
      }
      yield* abandonAttempt(transaction, inFlight);
      // The decision may have recorded an invalidation, which the next attempt has to have seen.
      target = yield* lockTarget(transaction, run.targetId);
    }
    const [attempt] = yield* transaction
      .insert(generationAttempts)
      .values({
        activationEpoch: target.activationEpoch,
        configurationVersion: target.currentConfigurationVersion,
        generationSequence: target.generationSequence + 1,
        invalidationSequenceSeen: target.invalidationSequence,
        leaseExpiresAt: sql`now() + make_interval(secs => ${ATTEMPT_LEASE_MS / 1000})`,
        leaseHolder: run.leaseHolder,
        targetId: target.id,
        tenantId,
      })
      .returning();
    if (attempt === undefined) {
      return yield* Effect.die('a generation attempt insert returned no row');
    }
    return { attempt, context: yield* contextOfTarget(target), intentIds, outcome: 'CLAIMED' } as const;
  }, withLifecyclePersistenceFailure);

type Claim = Extract<Effect.Success<ReturnType<ReturnType<typeof claimAttempt>>>, { readonly outcome: 'CLAIMED' }>;

/** The owners' confirmation of the declared context now, or the build outcome that states why there is none. */
const confirmContext = (context: Claim['context']) =>
  observeDeclaredContext(context).pipe(
    Effect.map(({ evidence, state }) => {
      if (state === 'VERIFIED') {
        return { evidence, verified: true } as const;
      }
      return state === 'REFUSED'
        ? ({ code: 'publication_context_refused', reason: 'OWNER_REFUSED_CONTEXT', verified: false } as const)
        : ({
            code: 'context_verification_unavailable',
            evidence,
            reason: 'CONTEXT_NOT_VERIFIED',
            verified: false,
          } as const);
    }),
  );

/** The build outcome of a context the owners did not confirm: nothing was built inside it. */
const unconfirmed = ({
  code,
  reason,
}: {
  readonly code: string;
  readonly reason: 'CONTEXT_NOT_VERIFIED' | 'OWNER_REFUSED_CONTEXT';
}) => ({
  contextVerified: false,
  outcome: {
    _tag: 'NotBuilt' as const,
    code,
    detail: 'The owners did not confirm the declared publication context.',
    evidence: [],
    reason,
  },
});

/** The address owner's statements of a confirmation; another statement is another arrangement of hosts (#1735). */
const addressStatementOf = (evidence: readonly ContextEvidence[]) =>
  evidence.flatMap(({ owner, reference }) => (owner === 'STOREFRONT_ADDRESSES' ? [reference] : [])).join(' ');

/** Why a staged candidate is not issued, or nothing where the owners confirm what it was built under. */
const switchRefusalOf = (
  atSwitch: Effect.Success<ReturnType<typeof confirmContext>>,
  builtUnder: string | undefined,
) => {
  if (!atSwitch.verified && atSwitch.reason === 'OWNER_REFUSED_CONTEXT') {
    return atSwitch.reason;
  }
  const addresses = addressStatementOf(atSwitch.evidence);
  // Another statement is a confirmed change even while another owner is unavailable. A missing one says nothing.
  if (addresses !== builtUnder && (atSwitch.verified || addresses !== '')) {
    return 'ADDRESSES_CHANGED';
  }
  return atSwitch.verified ? undefined : atSwitch.reason;
};

/** What one build hands to its staging and switch. */
interface BuiltCandidate {
  /** The address statements the build ended under; none where nothing was built inside a confirmed context. */
  readonly addresses?: string;
  readonly contextVerified: boolean;
  readonly outcome: BuildOutcome;
}

/**
 * Verifies the context before and after the build, and builds only inside a confirmed context whose addresses stayed
 * arranged the same. The confirmation that stood at the end is kept with the candidate, so its bound limits how long
 * the candidate is issued.
 */
const buildCandidate = Effect.fn('Refresh.buildCandidate')(function* buildCandidate(
  tenantId: string,
  { attempt, context }: Claim,
) {
  const before = yield* confirmContext(context);
  if (!before.verified) {
    return unconfirmed(before);
  }
  const builders = yield* OutputBuilders;
  const request = {
    activationEpoch: ActivationEpochSchema.make(attempt.activationEpoch),
    attemptId: GenerationAttemptIdSchema.make(attempt.id),
    configurationVersion: ConfigurationVersionSchema.make(attempt.configurationVersion),
    context,
    invalidationSequenceSeen: InvalidationSequenceSchema.make(attempt.invalidationSequenceSeen),
    targetId: PublicationTargetIdSchema.make(attempt.targetId),
    tenantId: PublicationTenantIdSchema.make(tenantId),
  };
  // In this order: the second confirmation is of the moment the build was done.
  const [outcome, after] = yield* Effect.all(
    [
      // The stored feed state reads for the Tenant of this build and for no other.
      incrementally(
        request,
        builders.build(request).pipe(Effect.updateService(FeedStateTenant, () => Option.some(tenantId))),
      ),
      confirmContext(context),
    ],
    { concurrency: 1 },
  );
  if (!after.verified) {
    return unconfirmed(after);
  }
  const addresses = addressStatementOf(after.evidence);
  if (addresses !== addressStatementOf(before.evidence)) {
    return unconfirmed({ code: 'context_changed_during_build', reason: 'CONTEXT_NOT_VERIFIED' });
  }
  return {
    addresses,
    contextVerified: true,
    outcome: Predicate.isTagged(outcome, 'Built')
      ? { ...outcome, evidence: [...outcome.evidence, ...after.evidence] }
      : outcome,
  };
});

/** The build of a builder that ended with a defect: nothing was built and nothing about the items is known. */
const defectiveBuild = {
  contextVerified: false,
  outcome: {
    _tag: 'NotBuilt' as const,
    code: 'BUILD_DEFECT',
    detail: 'The build ended unexpectedly.',
    evidence: [],
    reason: 'MANDATORY_FACT_UNVERIFIABLE' as const,
  },
};

/** A staged candidate waiting for its issuance, and the revision that was published when it was staged. */
interface StagedCandidate {
  readonly expectedPrevious: string | undefined;
  readonly outcome: 'STAGED';
  readonly revisionId: string;
}

const stagedCandidate = Effect.fn('Refresh.stagedCandidate')(function* stagedCandidate(
  transaction: LifecycleTransaction,
  { attempt }: Claim,
  revisionId: string,
) {
  const [pointer] = yield* transaction
    .select({ revisionId: publishedRevisions.revisionId })
    .from(publishedRevisions)
    .where(
      and(
        eq(publishedRevisions.tenantId, transaction.scope.tenantId),
        eq(publishedRevisions.targetId, attempt.targetId),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);
  return { expectedPrevious: pointer?.revisionId, outcome: 'STAGED', revisionId } satisfies StagedCandidate;
});

/** A confirmation outside the transaction can return after another worker has already issued a replacement. */
const rejectSwitch = Effect.fn('Refresh.rejectSwitch')(function* rejectSwitch(
  transaction: LifecycleTransaction,
  { attempt }: Claim,
  { expectedPrevious }: StagedCandidate,
  reason: NonNullable<ReturnType<typeof switchRefusalOf>>,
) {
  const target = yield* lockTarget(transaction, attempt.targetId);
  if (
    target.intentState !== 'ACTIVE' ||
    target.activationEpoch !== attempt.activationEpoch ||
    target.invalidationSequence !== attempt.invalidationSequenceSeen
  ) {
    return false;
  }
  const previous = yield* publishedRevisionOf(transaction, target.id);
  if (previous?.id !== expectedPrevious) {
    // The replacement may have been confirmed later than this answer, so it is kept and checked again now.
    yield* bringRefreshForward(transaction, target.id);
    return false;
  }
  // An outage says nothing new about the issue. A confirmed change supersedes even evidence with a future bound, and
  // every other candidate built before it, also where nothing is issued yet.
  if (reason !== 'CONTEXT_NOT_VERIFIED') {
    yield* stopIssuing(transaction, {
      invalidationSequence: target.invalidationSequence,
      occasion: attempt.id,
      subjectKey: reason,
      targetId: target.id,
    });
  }
  yield* bringRefreshForward(transaction, target.id);
  return true;
});

/** Brings the target forward for a short retry; the scheduler admits it when the wait has passed. */
const scheduleRetry = Effect.fn('Refresh.scheduleRetry')(function* scheduleRetry(
  transaction: LifecycleTransaction,
  targetId: string,
) {
  const { tenantId } = transaction.scope;
  const recent = yield* transaction
    .select({ state: generationAttempts.state })
    .from(generationAttempts)
    .where(and(eq(generationAttempts.tenantId, tenantId), eq(generationAttempts.targetId, targetId)))
    .orderBy(desc(generationAttempts.generationSequence))
    .limit(FAILURES_COUNTED)
    .pipe(withLifecyclePersistenceFailure);
  const end = recent.findIndex(({ state }) => state !== 'FAILED');
  const failures = end === -1 ? recent.length : end;
  const delay = retryDelayOf(failures);
  if (delay === undefined) {
    yield* Effect.logWarning('A publication keeps failing; only its interval brings it forward now').pipe(
      Effect.annotateLogs({ failures, targetId }),
    );
    return;
  }
  yield* transaction
    .update(refreshSchedules)
    .set({
      nextDueAt: sql`least(${refreshSchedules.nextDueAt}, now() + make_interval(secs => ${delay / 1000}))`,
      updatedAt: sql`now()`,
      version: sql`${refreshSchedules.version} + 1`,
    })
    .where(and(eq(refreshSchedules.tenantId, tenantId), eq(refreshSchedules.targetId, targetId)))
    .pipe(withLifecyclePersistenceFailure);
  yield* Effect.logInfo('A failed publication build will be tried again').pipe(
    Effect.annotateLogs({ delaySeconds: delay / 1000, failures, targetId }),
  );
});

/** A build that left no candidate: what it does to the published revision, and the end of its requests. */
const concludeNotStaged = Effect.fn('Refresh.concludeNotStaged')(function* concludeNotStaged(
  transaction: LifecycleTransaction,
  { attempt, intentIds }: Claim,
  failure: Extract<StageResult, { readonly _tag: 'NotStaged' }>,
) {
  if (failure.reason === 'ATTEMPT_SUPERSEDED') {
    return { outcome: 'SUPERSEDED' } satisfies BuildRunResult;
  }
  yield* applyContinuity(transaction, { occasion: attempt.id, staged: failure, targetId: attempt.targetId });
  yield* answerIntents(transaction, intentIds, { state: 'REJECTED' });
  if (TRANSIENT.has(failure.reason)) {
    yield* scheduleRetry(transaction, attempt.targetId);
  }
  return { outcome: 'NOT_STAGED', reason: failure.reason } satisfies BuildRunResult;
});

const finishAttempt = (claim: Claim, built: BuiltCandidate) =>
  Effect.fn('Refresh.finishAttempt')(function* finishInTransaction(transaction: LifecycleTransaction) {
    const { attempt } = claim;
    const staged: StageResult = yield* stagingOver(transaction).stage({
      attemptId: attempt.id,
      contextVerified: built.contextVerified,
      fencingToken: attempt.fencingToken,
      outcome: built.outcome,
    });
    return yield* Match.value(staged).pipe(
      Match.tag('Staged', ({ revisionId }) => stagedCandidate(transaction, claim, revisionId)),
      Match.tag('NotStaged', (failure) => concludeNotStaged(transaction, claim, failure)),
      Match.exhaustive,
    );
  });

/**
 * Withdraws a sitemap whose application the Storefront Registry states is retired (#1737). No other answer withdraws
 * one: a refusal that may end, an empty set and an outage only stop issuing, and a sitemap has no operator disable. A
 * withdrawal that does not happen here is asked again by the next build.
 */
const withdrawRetiredSitemap = Effect.fn('Refresh.withdrawRetiredSitemap')(function* withdrawRetiredSitemap(
  tenantId: string,
  { attempt, context }: Claim,
) {
  if (!Predicate.isTagged(context, 'SitemapContext')) {
    return;
  }
  const storefront = yield* StorefrontContextPort;
  const application = yield* storefront.confirmApplication(context.application);
  if (!Predicate.isTagged(application, 'OwnerRefused') || application.reason !== 'APPLICATION_RETIRED') {
    return;
  }
  const actions = yield* RefreshSystemActions;
  yield* actions
    .withdrawTarget(
      {
        idempotencyKey: `channel-publication.application-retired:${attempt.targetId}:${attempt.activationEpoch}`,
        tenantId,
      },
      {
        activationEpoch: ActivationEpochSchema.make(attempt.activationEpoch),
        targetId: PublicationTargetIdSchema.make(attempt.targetId),
      },
    )
    .pipe(
      Effect.catchTag('SystemActionUnavailable', ({ failure }) =>
        Effect.logWarning('The sitemap of a retired application was not withdrawn').pipe(
          Effect.annotateLogs({ failure, targetId: attempt.targetId }),
        ),
      ),
    );
});

/**
 * Issues the staged candidate through the registered Action and answers the requests it was built for. A refusal of the
 * switch leaves the pointer and the candidate as they are; a refusal of the workload leaves the requests open.
 */
const issueStaged = Effect.fn('Refresh.issueStaged')(function* issueStaged<Failure, Requirements>(
  tenantId: string,
  { attempt, intentIds }: Claim,
  { expectedPrevious, revisionId }: StagedCandidate,
  phase: TenantPhase<Failure, Requirements>,
) {
  const actions = yield* RefreshSystemActions;
  const payload = { revisionId: PublicationRevisionIdSchema.make(revisionId) };
  const answered = yield* actions
    .issueRevision(
      { idempotencyKey: `channel-publication.issue:${revisionId}`, tenantId },
      expectedPrevious === undefined
        ? payload
        : { ...payload, expectedPreviousRevisionId: PublicationRevisionIdSchema.make(expectedPrevious) },
    )
    .pipe(
      Effect.map(Option.some),
      Effect.catchIf(
        (failure) => failure.refused,
        () => Effect.succeedNone,
      ),
    );
  if (Option.isNone(answered)) {
    return { outcome: 'NOT_AUTHORIZED' } satisfies BuildRunResult;
  }
  const answer = answered.value;
  if (answer.outcome === 'ISSUED') {
    yield* phase((transaction) =>
      answerIntents(transaction, intentIds, { satisfiedByAttemptId: attempt.id, state: 'SATISFIED' }),
    );
    return { outcome: 'ISSUED', revisionId } satisfies BuildRunResult;
  }
  if (!answer.reasons.every((reason) => OVERTAKEN.has(reason))) {
    yield* phase((transaction) => answerIntents(transaction, intentIds, { state: 'REJECTED' }));
  }
  return { outcome: 'CANDIDATE_KEPT', reasons: answer.reasons, revisionId } satisfies BuildRunResult;
});

export const runBuild = Effect.fn('Refresh.runBuild')(function* runBuild<Failure, Requirements>(
  run: BuildRun,
  phase: TenantPhase<Failure, Requirements>,
) {
  // While the Tenant is held for a restore nothing is built or issued for it. The hold is asked again before the
  // candidate is staged and before it is issued, so an attempt that outlives the moment the hold took effect issues
  // nothing, whatever it was built from.
  const restoreHold = yield* RestoreHold;
  const held = restoreHold.holds(run.tenantId);
  if (yield* held) {
    return { outcome: 'HELD_RESTORE' } satisfies BuildRunResult;
  }
  const actions = yield* RefreshSystemActions;
  // A removed enrollment is met before anything is claimed or read; an unanswered check fails the delivery.
  const admitted = yield* actions.enrolled(revisionBuilderWorkload, run.tenantId).pipe(
    Effect.as(true),
    Effect.catchIf(
      (failure) => failure.refused,
      () => Effect.succeed(false),
    ),
  );
  if (!admitted) {
    return { outcome: 'NOT_AUTHORIZED' } satisfies BuildRunResult;
  }
  const claim = yield* phase(claimAttempt(run));
  if (claim.outcome !== 'CLAIMED') {
    return { outcome: claim.outcome } satisfies BuildRunResult;
  }
  const ended = yield* settled(buildCandidate(run.tenantId, claim));
  if (Exit.isFailure(ended)) {
    yield* Effect.logError('A publication build ended with a defect', ended.cause).pipe(
      Effect.annotateLogs({ attemptId: claim.attempt.id, targetId: claim.attempt.targetId }),
    );
  }
  const built: BuiltCandidate = Exit.isSuccess(ended) ? ended.value : defectiveBuild;
  if (yield* held) {
    return { outcome: 'HELD_RESTORE' } satisfies BuildRunResult;
  }
  const finished = yield* phase(finishAttempt(claim, built)).pipe(
    // The lease was taken while the build ran: the holder of the newer attempt answers the request.
    Effect.catchTag('AttemptFenced', () => Effect.succeed({ outcome: 'SUPERSEDED' } as const)),
  );
  if (finished.outcome === 'NOT_STAGED' && finished.reason === 'OWNER_REFUSED_CONTEXT') {
    yield* withdrawRetiredSitemap(run.tenantId, claim);
  }
  if (finished.outcome !== 'STAGED') {
    return finished;
  }
  // #1735: host, path and preferred host are confirmed again at the switch, not only when the build ended.
  const atSwitch = yield* confirmContext(claim.context);
  const reason = switchRefusalOf(atSwitch, built.addresses);
  if (reason !== undefined) {
    const current = yield* phase((transaction) => rejectSwitch(transaction, claim, finished, reason));
    if (current && reason === 'OWNER_REFUSED_CONTEXT') {
      yield* withdrawRetiredSitemap(run.tenantId, claim);
    }
    return {
      outcome: 'CANDIDATE_KEPT',
      reasons: ['CONTEXT_NOT_VERIFIED'],
      revisionId: finished.revisionId,
    } satisfies BuildRunResult;
  }
  // The last look before the Action that issues: a held Tenant keeps its staged candidate and issues nothing.
  if (yield* held) {
    return { outcome: 'HELD_RESTORE' } satisfies BuildRunResult;
  }
  return yield* issueStaged(run.tenantId, claim, finished, phase);
});
