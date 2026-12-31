import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import { Effect } from 'effect';

import {
  generationAttempts,
  invalidations,
  publicationRevisions,
  publishedRevisions,
  refreshIntents,
  refreshSchedules,
} from '../database/schema.ts';
import type { publicationTargets } from '../database/schema.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';
import { UNANSWERED_COUNTED } from './policy.ts';
import type { RefreshFacts } from './policy.ts';

type TargetRow = typeof publicationTargets.$inferSelect;

/** One facts batch stays far below PostgreSQL's bind-parameter limit without dropping or capping targets. */
const TARGETS_PER_FACTS_READ = 1000;

/** All stored facts one batch of targets needs, in five reads. */
const readFactsBatch = Effect.fn('Refresh.factsBatch')(function* readFactsBatch(
  transaction: LifecycleTransaction,
  targets: readonly TargetRow[],
) {
  if (targets.length === 0) {
    return [];
  }
  const { tenantId } = transaction.scope;
  const targetIds = targets.map(({ id }) => id);
  const targetEpochs = sql.join(
    targets.map((target) => sql`(${target.id}::uuid, ${target.activationEpoch}::integer)`),
    sql`, `,
  );

  const rankedAttempts = transaction
    .select({
      activationEpoch: generationAttempts.activationEpoch,
      configurationVersion: generationAttempts.configurationVersion,
      fencingToken: generationAttempts.fencingToken,
      generationSequence: generationAttempts.generationSequence,
      id: generationAttempts.id,
      invalidationSequenceSeen: generationAttempts.invalidationSequenceSeen,
      leaseExpiresAt: generationAttempts.leaseExpiresAt,
      position:
        sql<number>`row_number() over (partition by ${generationAttempts.targetId} order by ${generationAttempts.generationSequence} desc)`.as(
          'position',
        ),
      startedAt: generationAttempts.startedAt,
      state: generationAttempts.state,
      targetId: generationAttempts.targetId,
    })
    .from(generationAttempts)
    .where(and(eq(generationAttempts.tenantId, tenantId), inArray(generationAttempts.targetId, targetIds)))
    .as('ranked_attempts');

  const rankedInvalidations = transaction
    .select({
      businessIntentKey: invalidations.businessIntentKey,
      position:
        sql<number>`row_number() over (partition by ${invalidations.targetId} order by ${invalidations.sequence} desc)`.as(
          'position',
        ),
      sequence: invalidations.sequence,
      targetId: invalidations.targetId,
    })
    .from(invalidations)
    .where(and(eq(invalidations.tenantId, tenantId), inArray(invalidations.targetId, targetIds)))
    .as('ranked_invalidations');

  const rankedIntents = transaction
    .select({
      id: refreshIntents.id,
      position:
        sql<number>`row_number() over (partition by ${refreshIntents.targetId} order by ${refreshIntents.requestedAt} desc, ${refreshIntents.id} desc)`.as(
          'position',
        ),
      requestedAt: refreshIntents.requestedAt,
      targetId: refreshIntents.targetId,
    })
    .from(refreshIntents)
    .where(
      and(
        eq(refreshIntents.tenantId, tenantId),
        inArray(refreshIntents.targetId, targetIds),
        sql`(${refreshIntents.targetId}, ${refreshIntents.activationEpoch}) in (${targetEpochs})`,
        eq(refreshIntents.state, 'REQUESTED'),
      ),
    )
    .as('ranked_intents');

  const [attempts, invalidationsOfTargets, intents, published, schedules] = yield* Effect.all(
    [
      transaction
        .select({
          activationEpoch: rankedAttempts.activationEpoch,
          configurationVersion: rankedAttempts.configurationVersion,
          fencingToken: rankedAttempts.fencingToken,
          generationSequence: rankedAttempts.generationSequence,
          id: rankedAttempts.id,
          invalidationSequenceSeen: rankedAttempts.invalidationSequenceSeen,
          leaseExpiresAt: rankedAttempts.leaseExpiresAt,
          startedAt: rankedAttempts.startedAt,
          state: rankedAttempts.state,
          targetId: rankedAttempts.targetId,
        })
        .from(rankedAttempts)
        .where(eq(rankedAttempts.position, 1)),
      transaction
        .select({
          businessIntentKey: rankedInvalidations.businessIntentKey,
          sequence: rankedInvalidations.sequence,
          targetId: rankedInvalidations.targetId,
        })
        .from(rankedInvalidations)
        .where(eq(rankedInvalidations.position, 1)),
      transaction
        .select({
          id: rankedIntents.id,
          requestedAt: rankedIntents.requestedAt,
          targetId: rankedIntents.targetId,
        })
        .from(rankedIntents)
        .where(lte(rankedIntents.position, UNANSWERED_COUNTED))
        .orderBy(rankedIntents.targetId, rankedIntents.position),
      transaction
        .select({
          generationSequence: publicationRevisions.generationSequence,
          targetId: publishedRevisions.targetId,
          validUntil: publicationRevisions.validUntil,
        })
        .from(publishedRevisions)
        .innerJoin(
          publicationRevisions,
          and(
            eq(publicationRevisions.tenantId, publishedRevisions.tenantId),
            eq(publicationRevisions.id, publishedRevisions.revisionId),
          ),
        )
        .where(and(eq(publishedRevisions.tenantId, tenantId), inArray(publishedRevisions.targetId, targetIds))),
      transaction
        .select({
          intervalSeconds: refreshSchedules.intervalSeconds,
          nextDueAt: refreshSchedules.nextDueAt,
          targetId: refreshSchedules.targetId,
        })
        .from(refreshSchedules)
        .where(and(eq(refreshSchedules.tenantId, tenantId), inArray(refreshSchedules.targetId, targetIds))),
    ],
    { concurrency: 1 },
  );

  const attemptByTarget = new Map(attempts.map((attempt) => [attempt.targetId, attempt] as const));
  const invalidationByTarget = new Map(
    invalidationsOfTargets.map((invalidation) => [invalidation.targetId, invalidation] as const),
  );
  const intentsByTarget = new Map<string, (typeof intents)[number][]>();
  for (const intent of intents) {
    const forTarget = intentsByTarget.get(intent.targetId);
    if (forTarget === undefined) {
      intentsByTarget.set(intent.targetId, [intent]);
    } else {
      forTarget.push(intent);
    }
  }
  const publishedByTarget = new Map(published.map((revision) => [revision.targetId, revision] as const));
  const scheduleByTarget = new Map(schedules.map((schedule) => [schedule.targetId, schedule] as const));

  return targets.map((target) => {
    const attempt = attemptByTarget.get(target.id);
    const invalidation = invalidationByTarget.get(target.id);
    const openIntents = intentsByTarget.get(target.id) ?? [];
    const [intent] = openIntents;
    const publication = publishedByTarget.get(target.id);
    const schedule = scheduleByTarget.get(target.id);
    const facts: RefreshFacts = {
      activationEpoch: target.activationEpoch,
      configurationVersion: target.currentConfigurationVersion,
      invalidation,
      latestAttempt:
        attempt === undefined
          ? undefined
          : {
              ...attempt,
              leaseExpiresAt: attempt.leaseExpiresAt.getTime(),
              startedAt: attempt.startedAt.getTime(),
            },
      nextDueAt: schedule?.nextDueAt.getTime(),
      openIntent:
        intent === undefined
          ? undefined
          : {
              id: intent.id,
              requestedAt: intent.requestedAt.getTime(),
              unanswered: openIntents.length,
            },
      published:
        publication === undefined
          ? undefined
          : {
              generationSequence: publication.generationSequence,
              validUntil: publication.validUntil?.getTime(),
            },
    };
    return { facts, target };
  });
}, withLifecyclePersistenceFailure);

/** All stored facts the due rule reads for the named active targets, in batches of five bounded reads. */
export const refreshFactsOfMany = Effect.fn('Refresh.factsMany')(function* refreshFactsOfMany(
  transaction: LifecycleTransaction,
  targets: readonly TargetRow[],
) {
  const batches: TargetRow[][] = [];
  for (let offset = 0; offset < targets.length; offset += TARGETS_PER_FACTS_READ) {
    batches.push(targets.slice(offset, offset + TARGETS_PER_FACTS_READ));
  }
  return yield* Effect.forEach(batches, (batch) => readFactsBatch(transaction, batch), {
    concurrency: 1,
  }).pipe(Effect.map((results) => results.flat()));
});

/** The stored facts of one target that the due rule reads, and the interval its schedule states. */
export const refreshFactsOf = Effect.fn('Refresh.facts')(function* refreshFactsOf(
  transaction: LifecycleTransaction,
  target: TargetRow,
) {
  const { tenantId } = transaction.scope;
  // One connection: the reads run one after another.
  const [[attempt], [invalidation], intents, [published], [schedule]] = yield* Effect.all(
    [
      transaction
        .select()
        .from(generationAttempts)
        .where(and(eq(generationAttempts.tenantId, tenantId), eq(generationAttempts.targetId, target.id)))
        .orderBy(desc(generationAttempts.generationSequence))
        .limit(1),
      transaction
        .select({ businessIntentKey: invalidations.businessIntentKey, sequence: invalidations.sequence })
        .from(invalidations)
        .where(and(eq(invalidations.tenantId, tenantId), eq(invalidations.targetId, target.id)))
        .orderBy(desc(invalidations.sequence))
        .limit(1),
      transaction
        .select({ id: refreshIntents.id, requestedAt: refreshIntents.requestedAt })
        .from(refreshIntents)
        .where(
          and(
            eq(refreshIntents.tenantId, tenantId),
            eq(refreshIntents.targetId, target.id),
            eq(refreshIntents.activationEpoch, target.activationEpoch),
            eq(refreshIntents.state, 'REQUESTED'),
          ),
        )
        .orderBy(desc(refreshIntents.requestedAt), desc(refreshIntents.id))
        .limit(UNANSWERED_COUNTED),
      transaction
        .select({
          generationSequence: publicationRevisions.generationSequence,
          validUntil: publicationRevisions.validUntil,
        })
        .from(publishedRevisions)
        .innerJoin(
          publicationRevisions,
          and(
            eq(publicationRevisions.tenantId, publishedRevisions.tenantId),
            eq(publicationRevisions.id, publishedRevisions.revisionId),
          ),
        )
        .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, target.id))),
      transaction
        .select({ intervalSeconds: refreshSchedules.intervalSeconds, nextDueAt: refreshSchedules.nextDueAt })
        .from(refreshSchedules)
        .where(and(eq(refreshSchedules.tenantId, tenantId), eq(refreshSchedules.targetId, target.id))),
    ],
    { concurrency: 1 },
  );
  const [intent] = intents;
  const facts: RefreshFacts = {
    activationEpoch: target.activationEpoch,
    configurationVersion: target.currentConfigurationVersion,
    invalidation,
    latestAttempt:
      attempt === undefined
        ? undefined
        : {
            ...attempt,
            leaseExpiresAt: attempt.leaseExpiresAt.getTime(),
            startedAt: attempt.startedAt.getTime(),
          },
    nextDueAt: schedule?.nextDueAt.getTime(),
    openIntent:
      intent === undefined
        ? undefined
        : { id: intent.id, requestedAt: intent.requestedAt.getTime(), unanswered: intents.length },
    published:
      published === undefined
        ? undefined
        : {
            generationSequence: published.generationSequence,
            validUntil: published.validUntil?.getTime(),
          },
  };
  return { facts, intervalSeconds: schedule?.intervalSeconds };
}, withLifecyclePersistenceFailure);
