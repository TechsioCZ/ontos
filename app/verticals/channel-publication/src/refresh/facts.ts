import { and, desc, eq } from 'drizzle-orm';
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
        .orderBy(desc(refreshIntents.requestedAt))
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
