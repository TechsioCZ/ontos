import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { TargetUnknown } from '../../shared/lifecycle-errors.ts';
import {
  publicationRevisions,
  publicationTargets,
  publishedRevisions,
  recipientRegistrationClaims,
} from '../database/schema.ts';
import { PublicationContextSchema } from '../domain/context.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';

/* The rows every operator operation starts from. Each read names the Tenant, next to row-level security. */

export type TargetRow = typeof publicationTargets.$inferSelect;

/** The target, locked for the rest of the transaction, so two operations on one target take turns. */
export const lockTarget = Effect.fn('TargetStore.lock')(function* lockTarget(
  transaction: LifecycleTransaction,
  targetId: string,
) {
  const [target] = yield* transaction
    .select()
    .from(publicationTargets)
    .where(and(eq(publicationTargets.tenantId, transaction.scope.tenantId), eq(publicationTargets.id, targetId)))
    .for('no key update')
    .pipe(withLifecyclePersistenceFailure);
  if (target === undefined) {
    return yield* new TargetUnknown({ code: 'target_not_found' });
  }
  return target;
});

/**
 * Keeps the target from changing until the transaction ends, for a Read that takes several statements about one attempt.
 * Staging, the switch and withdrawal lock the target `FOR NO KEY UPDATE`, which this conflicts with, so no per-item row
 * is removed between two statements; other Reads are not held up. An unknown target locks nothing.
 */
export const holdTarget = (transaction: ScopedTransactionExecutor, targetId: string) =>
  transaction
    .select({ id: publicationTargets.id })
    .from(publicationTargets)
    .where(and(eq(publicationTargets.tenantId, transaction.scope.tenantId), eq(publicationTargets.id, targetId)))
    .for('share')
    .pipe(withLifecyclePersistenceFailure, Effect.asVoid);

/** The declared context of a stored target. A row that does not decode is a defect, never a guessed context. */
export const contextOfTarget = (target: TargetRow) => {
  const shared = {
    application: {
      storefrontAppId: target.storefrontAppId,
      storefrontApplicationId: target.storefrontApplicationId,
    },
    audience: target.audience,
    channel: target.channel,
  };
  const declared =
    target.output === 'SITEMAP'
      ? {
          ...shared,
          _tag: 'SitemapContext' as const,
          siteArea: { host: target.siteHost, pathPrefix: target.sitePathPrefix },
        }
      : {
          ...shared,
          _tag: 'FeedContext' as const,
          commercial: {
            currency: target.currency,
            marketId: target.marketId,
            sellingLegalEntityId: target.sellingLegalEntityId,
          },
          language: target.language,
          output: target.output,
        };
  return Schema.decodeUnknownEffect(PublicationContextSchema)(declared).pipe(Effect.orDie);
};

/** Every registration claim the target has held, the released ones too. */
export const claimsOfTarget = (transaction: ScopedTransactionExecutor, targetId: string) =>
  transaction
    .select()
    .from(recipientRegistrationClaims)
    .where(
      and(
        eq(recipientRegistrationClaims.tenantId, transaction.scope.tenantId),
        eq(recipientRegistrationClaims.targetId, targetId),
      ),
    )
    .orderBy(recipientRegistrationClaims.heldAt)
    .pipe(withLifecyclePersistenceFailure);

/** The revision the target publishes now, as stored; none when it publishes nothing. */
export const publishedRevisionOf = Effect.fn('TargetStore.publishedRevision')(function* publishedRevisionOf(
  transaction: ScopedTransactionExecutor,
  targetId: string,
) {
  const [row] = yield* transaction
    .select({ revision: publicationRevisions })
    .from(publishedRevisions)
    .innerJoin(
      publicationRevisions,
      and(
        eq(publicationRevisions.tenantId, publishedRevisions.tenantId),
        eq(publicationRevisions.id, publishedRevisions.revisionId),
      ),
    )
    .where(and(eq(publishedRevisions.tenantId, transaction.scope.tenantId), eq(publishedRevisions.targetId, targetId)))
    .pipe(withLifecyclePersistenceFailure);
  return row?.revision;
});
