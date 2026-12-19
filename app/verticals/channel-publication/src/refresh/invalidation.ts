import type { ActionCollectorMethods, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Option } from 'effect';

import {
  invalidations,
  publicationTargets,
  publishedRevisions,
  revisionEvidence,
  sourceEvidence,
} from '../database/schema.ts';
import type { OwnerKey } from '../domain/context.ts';
import type { Channel } from '../domain/identifiers.ts';
import { ActivationEpochSchema, PublicationTargetIdSchema } from '../domain/identifiers.ts';
import { BusinessIntentKeys } from '../domain/intent.ts';
import { operatorSafeText } from '../lifecycle/diagnostics.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { requestRefresh } from '../operations/refresh-request.ts';
import type { refreshRequestedDomainEvents } from '../operations/refresh-request.ts';

/*
 * A known invalidation an owner stated (#1738, #1740): every active target of the Storefront application stops serving
 * what it built before this statement, in the statement's own transaction and regardless of any interval, and a rebuild
 * is asked for. A statement about one Channel reaches only that Channel's targets that materially depend on the owner,
 * so an independent target keeps being served. One owner signal invalidates one target once, however often it is
 * delivered.
 */

/**
 * The targets that materially depend on the owner: the published revision rests on its evidence, or, for Content, the
 * target is a sitemap, whose next build lists Content pages.
 */
export const dependsOnOwner = (tenantId: string, owner: OwnerKey): SQL =>
  sql`(${
    owner === 'CONTENT' ? sql`${publicationTargets.output} = 'SITEMAP'` : sql`false`
  } or exists (select 1 from ${publishedRevisions} inner join ${revisionEvidence} on ${revisionEvidence.tenantId} = ${publishedRevisions.tenantId} and ${revisionEvidence.revisionId} = ${publishedRevisions.revisionId} inner join ${sourceEvidence} on ${sourceEvidence.tenantId} = ${revisionEvidence.tenantId} and ${sourceEvidence.id} = ${revisionEvidence.evidenceId} where ${publishedRevisions.tenantId} = ${tenantId} and ${publishedRevisions.targetId} = ${publicationTargets.id} and ${sourceEvidence.owner} = ${owner}))`;

export interface InvalidationInput {
  /** Narrows the statement to this Channel's targets that materially depend on the owner. */
  readonly channel?: Channel | undefined;
  readonly observedAt: Date;
  readonly owner: OwnerKey;
  readonly principalId: string;
  readonly reason: 'OWNER_SIGNAL' | 'REVOCATION';
  /** The owner's own name of the statement; a repeat of it changes nothing. */
  readonly signalKey: string;
  readonly storefrontApplicationId: string;
  readonly subjectKey?: string | undefined;
}

export const invalidationIntakeOver = (transaction: ScopedTransactionExecutor) => {
  const { tenantId } = transaction.scope;

  /** Invalidates one target once for the statement; none when it was already recorded. */
  const invalidate = Effect.fn('InvalidationIntake.invalidate')(function* invalidate(
    collector: ActionCollectorMethods<typeof refreshRequestedDomainEvents>,
    input: InvalidationInput,
    target: typeof publicationTargets.$inferSelect,
  ) {
    const businessIntentKey = `signal:${input.owner}:${input.signalKey}:${target.id}`;
    const [recorded] = yield* transaction
      .select({ id: invalidations.id })
      .from(invalidations)
      .where(and(eq(invalidations.tenantId, tenantId), eq(invalidations.businessIntentKey, businessIntentKey)))
      .pipe(withLifecyclePersistenceFailure);
    if (recorded !== undefined) {
      return Option.none();
    }
    const sequence = target.invalidationSequence + 1;
    yield* transaction
      .insert(invalidations)
      .values({
        businessIntentKey,
        observedAt: input.observedAt,
        owner: input.owner,
        reason: input.reason,
        sequence,
        // A signal names its own subject; the operator reads it, so it is kept only when it is safe to show.
        subjectKey: input.subjectKey === undefined ? null : operatorSafeText(input.subjectKey),
        targetId: target.id,
        tenantId,
      })
      .pipe(withLifecyclePersistenceFailure);
    const targetId = PublicationTargetIdSchema.make(target.id);
    yield* requestRefresh(transaction, collector, {
      activationEpoch: target.activationEpoch,
      // The same occasion the scheduler would see, so it is announced once.
      businessIntentKey: BusinessIntentKeys.scheduledRefresh(
        targetId,
        ActivationEpochSchema.make(target.activationEpoch),
        `invalidation:${sequence}`,
      ),
      kind: 'INVALIDATION',
      principalId: input.principalId,
      targetId,
    });
    return Option.some(targetId);
  });

  const record = Effect.fn('InvalidationIntake.record')(function* record(
    collector: ActionCollectorMethods<typeof refreshRequestedDomainEvents>,
    input: InvalidationInput,
  ) {
    const narrowed =
      input.channel === undefined
        ? []
        : [eq(publicationTargets.channel, input.channel), dependsOnOwner(tenantId, input.owner)];
    // Locked in one order, so two statements about one application take turns and never wait on each other.
    const targets = yield* transaction
      .select()
      .from(publicationTargets)
      .where(
        and(
          eq(publicationTargets.tenantId, tenantId),
          eq(publicationTargets.storefrontApplicationId, input.storefrontApplicationId),
          eq(publicationTargets.intentState, 'ACTIVE'),
          ...narrowed,
        ),
      )
      .orderBy(publicationTargets.id)
      .for('no key update')
      .pipe(withLifecyclePersistenceFailure);
    // One after another: each records on the collector and moves its own target's sequence.
    const outcomes = yield* Effect.forEach(targets, (target) => invalidate(collector, input, target), {
      concurrency: 1,
    });
    const invalidatedTargetIds = outcomes.flatMap(Option.toArray);
    return { alreadyRecorded: outcomes.length - invalidatedTargetIds.length, invalidatedTargetIds };
  });

  return { record };
};
