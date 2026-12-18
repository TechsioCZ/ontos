import { defineScopedRoutine } from '@app/core-runtime';
import { and, eq, ne } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { RevisionIssuanceIdSchema } from '../../shared/lifecycle-identifiers.ts';
import { RevisionNotIssuable, RevisionUnknown, SwitchRefusalReasonSchema } from '../../shared/lifecycle-errors.ts';
import {
  artifactChunks,
  issuances,
  publicationRevisions,
  publicationTargets,
  publishedRevisions,
} from '../database/schema.ts';
import { BusinessIntentKeys } from '../domain/intent.ts';
import {
  ActivationEpochSchema,
  PublicationRevisionIdSchema,
  PublicationTargetIdSchema,
} from '../domain/identifiers.ts';
import { withLifecyclePersistenceFailure } from './persistence-failure.ts';
import type { LifecycleTransaction } from './transaction.ts';

/*
 * The switch of the published revision (#1735). The database decides: the pointer trigger refuses a switch unless every
 * condition holds in that statement, and `switch_refusals` states the same conditions as a list. This module takes the
 * target row lock first so that a concurrent withdrawal, activation or switch finishes before the decision is made,
 * asks the routine for the reasons so a refusal is typed and carries all of them, and only then writes the issuance
 * and the pointer. The trigger remains the guard if anything here is wrong.
 */

const SwitchRefusalsRowSchema = Schema.Struct({ switch_refusals: Schema.Array(Schema.String) });

/** The owner routine that lists every reason a revision cannot become the published one now. */
const switchRefusalsRoutine = defineScopedRoutine({
  name: 'switch_refusals',
  ownerModuleKey: 'commerce.channel-publication',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: SwitchRefusalsRowSchema,
  routineKey: 'lifecycle.switch-refusals',
  schema: 'channel_publication',
});

const isRefusalReason = Schema.is(SwitchRefusalReasonSchema);

export interface IssueInput {
  /** The revision the caller saw as published when it decided to switch; none when it saw none. */
  readonly expectedPrevious?: string | undefined;
  readonly revisionId: string;
}

const IssuedSchema = Schema.TaggedStruct('Issued', {
  activationEpoch: ActivationEpochSchema,
  issuanceId: RevisionIssuanceIdSchema,
  revisionId: PublicationRevisionIdSchema,
  targetId: PublicationTargetIdSchema,
});

/** A repeat of an issuance that took effect answers it, and says whether it still stands. */
const AlreadyIssuedSchema = Schema.TaggedStruct('AlreadyIssued', {
  issuanceId: RevisionIssuanceIdSchema,
  stillPublished: Schema.Boolean,
});

export const switchingOver = (transaction: LifecycleTransaction) => {
  const { tenantId } = transaction.scope;

  /** The revision's target row, locked: nothing that decides the switch changes until this transaction ends. */
  const lockRevisionTarget = Effect.fn('Switching.lockRevisionTarget')(function* lockRevisionTarget(
    revisionId: string,
  ) {
    const [revision] = yield* transaction
      .select({ activationEpoch: publicationRevisions.activationEpoch, targetId: publicationRevisions.targetId })
      .from(publicationRevisions)
      .where(and(eq(publicationRevisions.tenantId, tenantId), eq(publicationRevisions.id, revisionId)));
    if (revision === undefined) {
      return Option.none();
    }
    yield* transaction
      .select({ id: publicationTargets.id })
      .from(publicationTargets)
      .where(and(eq(publicationTargets.tenantId, tenantId), eq(publicationTargets.id, revision.targetId)))
      .for('no key update');
    return Option.some(revision);
  }, withLifecyclePersistenceFailure);

  const pointerOf = (targetId: string) =>
    transaction
      .select()
      .from(publishedRevisions)
      .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, targetId)));

  const refusalsOf = Effect.fn('Switching.refusalsOf')(function* refusalsOf(
    revisionId: string,
    targetId: string,
    expectedPrevious: string | undefined,
  ) {
    const rows = yield* transaction.invoke(switchRefusalsRoutine, [targetId, revisionId, expectedPrevious ?? null]);
    return (rows[0]?.switch_refusals ?? []).filter((reason) => isRefusalReason(reason));
  }, withLifecyclePersistenceFailure);

  const issue = Effect.fn('Switching.issue')(function* issue(input: IssueInput) {
    const located = yield* lockRevisionTarget(input.revisionId);
    if (Option.isNone(located)) {
      return yield* new RevisionUnknown({ code: 'revision_not_found' });
    }
    const revision = located.value;
    const { targetId } = revision;
    const [[existing], [current]] = yield* Effect.all(
      [
        transaction
          .select({ id: issuances.id })
          .from(issuances)
          .where(and(eq(issuances.tenantId, tenantId), eq(issuances.revisionId, input.revisionId))),
        pointerOf(targetId),
      ],
      { concurrency: 1 },
    ).pipe(withLifecyclePersistenceFailure);
    // A repeat of an issuance that happened is answered, never repeated: its outcome is the stored fact.
    if (existing !== undefined) {
      return AlreadyIssuedSchema.make({
        issuanceId: RevisionIssuanceIdSchema.make(existing.id),
        stillPublished: current?.revisionId === input.revisionId,
      });
    }
    const reasons = yield* refusalsOf(input.revisionId, targetId, input.expectedPrevious);
    const [first, ...rest] = reasons;
    if (first !== undefined) {
      return yield* new RevisionNotIssuable({ code: 'revision_not_issuable_conflict', reasons: [first, ...rest] });
    }
    const epoch = ActivationEpochSchema.make(revision.activationEpoch);
    const issuanceKey = BusinessIntentKeys.issuance(
      PublicationTargetIdSchema.make(targetId),
      PublicationRevisionIdSchema.make(input.revisionId),
      epoch,
    );
    const [issuance] = yield* transaction
      .insert(issuances)
      .values({
        activationEpoch: epoch,
        businessIntentKey: issuanceKey,
        previousRevisionId: current?.revisionId ?? null,
        revisionId: input.revisionId,
        targetId,
        tenantId,
      })
      .returning({ id: issuances.id })
      .pipe(withLifecyclePersistenceFailure);
    if (issuance === undefined) {
      return yield* new RevisionUnknown({ code: 'revision_not_found' });
    }
    yield* (
      current === undefined
        ? transaction.insert(publishedRevisions).values({
            activationEpoch: epoch,
            issuanceId: issuance.id,
            previousRevisionId: null,
            revisionId: input.revisionId,
            targetId,
            tenantId,
          })
        : transaction
            .update(publishedRevisions)
            .set({
              activationEpoch: epoch,
              issuanceId: issuance.id,
              previousRevisionId: current.revisionId,
              revisionId: input.revisionId,
            })
            .where(and(eq(publishedRevisions.tenantId, tenantId), eq(publishedRevisions.targetId, targetId)))
    ).pipe(withLifecyclePersistenceFailure);
    // E1=B: a superseded revision keeps no bytes. Only the revision now published and one candidate hold them.
    yield* transaction
      .delete(artifactChunks)
      .where(
        and(
          eq(artifactChunks.tenantId, tenantId),
          eq(artifactChunks.targetId, targetId),
          ne(artifactChunks.revisionId, input.revisionId),
        ),
      )
      .pipe(withLifecyclePersistenceFailure);
    return IssuedSchema.make({
      activationEpoch: epoch,
      issuanceId: RevisionIssuanceIdSchema.make(issuance.id),
      revisionId: PublicationRevisionIdSchema.make(input.revisionId),
      targetId: PublicationTargetIdSchema.make(targetId),
    });
  });

  return { issue };
};
