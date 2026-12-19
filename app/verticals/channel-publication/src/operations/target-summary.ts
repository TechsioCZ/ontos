import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { TargetUnknown } from '../../shared/lifecycle-errors.ts';
import { configurationVersions, publicationTargets } from '../database/schema.ts';
import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  PublicationTargetIdSchema,
  StorefrontAppIdSchema,
} from '../domain/identifiers.ts';
import { PublicationOutputSchema } from '../domain/outputs.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { TargetRow } from './target-store.ts';

/* What every diagnostic Read states about the target it answers for (#1742). Each query names the Tenant. */

const IntentState = Schema.Literals(['ACTIVE', 'NEVER_ACTIVATED', 'WITHDRAWN']);

/** A stored row that does not decode is a defect of the data, never an answer with a guessed field. */
export const summaryOf = Effect.fn('TargetSummary.summarize')(
  function* summarize(target: TargetRow, displayName: string | null) {
    const summary = {
      channel: yield* Schema.decodeUnknownEffect(Schema.Literals(['B2B', 'B2C']))(target.channel),
      configurationVersion: ConfigurationVersionSchema.make(target.currentConfigurationVersion),
      intent: {
        epoch: ActivationEpochSchema.make(target.activationEpoch),
        state: yield* Schema.decodeUnknownEffect(IntentState)(target.intentState),
      },
      output: yield* Schema.decodeUnknownEffect(PublicationOutputSchema)(target.output),
      storefrontAppId: StorefrontAppIdSchema.make(target.storefrontAppId),
      targetId: PublicationTargetIdSchema.make(target.id),
    };
    const named = displayName === null ? summary : { ...summary, displayName };
    const spoken = target.language === null ? named : { ...named, language: target.language };
    return target.siteHost === null || target.sitePathPrefix === null
      ? spoken
      : { ...spoken, siteArea: { host: target.siteHost, pathPrefix: target.sitePathPrefix } };
  },
  (summary) => Effect.orDie(summary),
);

/** A target joined with the version of its configuration that is in force. */
export const onEffectiveConfiguration = and(
  eq(configurationVersions.tenantId, publicationTargets.tenantId),
  eq(configurationVersions.targetId, publicationTargets.id),
  eq(configurationVersions.version, publicationTargets.currentConfigurationVersion),
);

/** The target of this Tenant with the name of its effective configuration; anything else is unknown. */
export const readTarget = Effect.fn('TargetSummary.read')(function* readTarget(
  transaction: ScopedTransactionExecutor,
  targetId: string,
) {
  const [row] = yield* transaction
    .select({ displayName: configurationVersions.displayName, target: publicationTargets })
    .from(publicationTargets)
    .innerJoin(configurationVersions, onEffectiveConfiguration)
    .where(and(eq(publicationTargets.tenantId, transaction.scope.tenantId), eq(publicationTargets.id, targetId)))
    .pipe(withLifecyclePersistenceFailure);
  if (row === undefined) {
    return yield* new TargetUnknown({ code: 'target_not_found' });
  }
  return { summary: yield* summaryOf(row.target, row.displayName), target: row.target };
});
