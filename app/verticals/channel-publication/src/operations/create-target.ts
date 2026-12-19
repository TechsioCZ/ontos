import type { ActionCollectorMethods, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Match, Option, Predicate } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { CreateTargetPayloadSchema } from '../../shared/operator-contracts.ts';
import {
  PublicKeyUnavailable,
  PublicationContextRefused,
  PublicationTargetAlreadyExists,
} from '../../shared/operator-errors.ts';
import { configurationVersions, intentEvents, publicationTargets, refreshSchedules } from '../database/schema.ts';
import { contextIdentityKey, outputOf } from '../domain/context.ts';
import { ActivationEpochSchema, ConfigurationVersionSchema, PublicationTargetIdSchema } from '../domain/identifiers.ts';
import { BusinessIntentKeys, activationEpochOf, initialIntent } from '../domain/intent.ts';
import { formatOf } from '../feeds/build.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { PublicKeyPort, publicKeyDigestOf } from './public-key.ts';
import { storeContextEvidence, verifyDeclaredContext } from './context-verification.ts';
import { DEFAULT_REFRESH_INTERVAL_SECONDS } from './refresh-interval.ts';
import type { refreshRequestedDomainEvents } from './refresh-request.ts';
import { requestRefresh } from './refresh-request.ts';
import { claimForTarget } from './registration-claim.ts';
import { nextDueIn } from './refresh-schedule.ts';

/*
 * Creating a Publication Target (#1720, #1743): one identity per exact context. A feed is created without any intent to
 * publish it. A sitemap is a standard capability, so creating its target is that intent and a first build is asked for.
 */

export interface CreateTargetRequest {
  readonly collector: ActionCollectorMethods<typeof refreshRequestedDomainEvents>;
  readonly payload: typeof CreateTargetPayloadSchema.Type;
  readonly principalId: string;
}

export const createTarget = Effect.fn('TargetOperations.createTarget')(function* createTarget(
  transaction: ScopedTransactionExecutor,
  { collector, payload, principalId }: CreateTargetRequest,
) {
  const { context, displayName, registration } = payload;
  const { tenantId } = transaction.scope;
  const output = outputOf(context);
  // What the recipient cannot take of a feed context is refused here: the context never changes afterwards (#1720).
  if (Predicate.isTagged(context, 'FeedContext') && formatOf(context.output).refuseContext(context) !== undefined) {
    return yield* new PublicationContextRefused({ code: 'publication_context_refused' });
  }
  const evidence = yield* verifyDeclaredContext(context);
  const random = yield* SecureRandom.SecureRandom;
  const targetId = PublicationTargetIdSchema.make(yield* random.uuidV4());
  const key = yield* (yield* PublicKeyPort).keyFor(tenantId, targetId);
  if (Option.isNone(key)) {
    return yield* new PublicKeyUnavailable({ code: 'public_key_unavailable' });
  }
  const publicKeyDigest = yield* publicKeyDigestOf(key.value);
  const intent = initialIntent(output);
  const activationEpoch = activationEpochOf(intent);
  const intentState = Predicate.isTagged(intent, 'Active') ? ('ACTIVE' as const) : ('NEVER_ACTIVATED' as const);
  const scope = Match.value(context).pipe(
    Match.discriminatorsExhaustive('_tag')({
      FeedContext: ({ commercial, language }) => ({
        currency: commercial.currency,
        language,
        marketId: commercial.marketId,
        sellingLegalEntityId: commercial.sellingLegalEntityId,
      }),
      SitemapContext: ({ siteArea }) => ({ siteHost: siteArea.host, sitePathPrefix: siteArea.pathPrefix }),
    }),
  );
  const [created] = yield* transaction
    .insert(publicationTargets)
    .values({
      ...scope,
      activationEpoch,
      audience: context.audience,
      channel: context.channel,
      createdByPrincipalId: principalId,
      id: targetId,
      identityKey: contextIdentityKey(context),
      intentState,
      output,
      publicKeyDigest,
      storefrontAppId: context.application.storefrontAppId,
      storefrontApplicationId: context.application.storefrontApplicationId,
      tenantId,
    })
    .onConflictDoNothing()
    .returning({ id: publicationTargets.id })
    .pipe(withLifecyclePersistenceFailure);
  if (created === undefined) {
    return yield* new PublicationTargetAlreadyExists({ code: 'publication_target_already_exists' });
  }
  yield* transaction
    .insert(configurationVersions)
    .values({
      createdByPrincipalId: principalId,
      displayName: displayName ?? null,
      targetId,
      tenantId,
      version: 1,
    })
    .pipe(withLifecyclePersistenceFailure);
  yield* storeContextEvidence(transaction, targetId, evidence);
  yield* transaction
    .insert(refreshSchedules)
    .values({
      intervalSeconds: DEFAULT_REFRESH_INTERVAL_SECONDS,
      nextDueAt: nextDueIn(DEFAULT_REFRESH_INTERVAL_SECONDS),
      targetId,
      tenantId,
    })
    .pipe(withLifecyclePersistenceFailure);
  if (registration !== undefined) {
    yield* claimForTarget(transaction, { id: targetId, output }, registration);
  }
  const result = {
    activationEpoch: ActivationEpochSchema.make(activationEpoch),
    configurationVersion: ConfigurationVersionSchema.make(1),
    intentState,
    output,
    targetId,
  };
  if (intentState !== 'ACTIVE') {
    return result;
  }
  yield* transaction
    .insert(intentEvents)
    .values({
      activationEpoch,
      actorPrincipalId: principalId,
      businessIntentKey: BusinessIntentKeys.activation(targetId, activationEpoch),
      kind: 'ACTIVATED',
      targetId,
      tenantId,
    })
    .pipe(withLifecyclePersistenceFailure);
  const refreshIntentId = yield* requestRefresh(transaction, collector, {
    activationEpoch,
    businessIntentKey: BusinessIntentKeys.activation(targetId, activationEpoch),
    kind: 'CONFIGURATION',
    principalId,
    targetId,
  });
  return { ...result, refreshIntentId };
});
