import {
  ActiveApplicationCompositionConfigLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  defineOutboxWorkerEntry,
  extractOutboxWorkerSubscriptions,
  OutboxWorkerTenantScopeLive,
  SystemPrincipalContextResolverLive,
} from '@app/core-runtime/outbox/worker';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { symmyBulkOwnerOperationOf } from '../../../verticals/symmy-integration/shared/domain/symmy-bulk-owner-operations.ts';
import { symmyBulkOwnerCall } from '../../../verticals/symmy-integration/shared/domain/symmy-bulk-owner-request.ts';
import { ultramodernApiMarker } from '../../../verticals/symmy-integration/shared/ultramodern-build.ts';
import { SymmyCatalogPricingInventoryAdaptersLive } from '../../../verticals/symmy-integration/src/services/symmy-catalog-pricing-inventory-adapters.ts';
import type { SymmyEffectAdapter } from '../../../verticals/symmy-integration/src/services/symmy-effect-adapters.service.ts';
import { symmyJobWorkerUnavailable } from '../../../verticals/symmy-integration/src/services/symmy-job-worker-error.ts';
import {
  SymmyEffectAdapters,
  SymmyEffectAdaptersLive,
  SymmyJobExecutionPersistenceLive,
  SymmyWorkerIdentityLive,
} from '../../../verticals/symmy-integration/src/services/symmy-job-worker.service.ts';
import { SymmyJobNotificationStoreLive } from '../../../verticals/symmy-integration/src/services/symmy-job-notification-store.ts';
import { SymmyJobNotificationLive } from '../../../verticals/symmy-integration/src/services/symmy-job-notification.service.ts';
import {
  SymmyJobPrivacyDispatchGateway,
  symmyJobPrivacyDispatchGatewayService,
} from '../../../verticals/symmy-integration/src/services/symmy-job-privacy-dispatch-gateway.service.ts';
import { SymmyPartyCommerceAdaptersLive } from '../../../verticals/symmy-integration/src/services/symmy-party-commerce-adapters.ts';
import { SymmyPolicyFixtureAdaptersLive } from '../../../verticals/symmy-integration/src/services/symmy-policy-fixture-adapters.ts';
import {
  outboxWorkerCorePersistenceLive,
  outboxWorkerDatabaseConfigLive,
  outboxWorkerLayer,
  outboxWorkerRepositoryLive,
  symmyWorkerStaffWritersLive,
} from '../../../verticals/symmy-integration/src/worker-host/layer.ts';
import { outboxWorkers } from '../../../verticals/symmy-integration/src/workers/index.ts';
import { symmyIntegrationBackendRegistration } from '../../../verticals/symmy-integration/vertical.runtime-declaration.ts';

/**
 * Symmy's worker host as the release after this one composes it: it starts bulk price calls. This release only ends
 * them, so the one thing substituted is that its price adapter opens such calls as well; every other owner operation
 * stays as this release composes it. The call itself, its delegated context, its pins and its transport are this
 * release's own; the command of a Price for an existing list is sent as admitted.
 */
const startsPriceCalls = (adapter: SymmyEffectAdapter): SymmyEffectAdapter => {
  const { bulkRecovery, operation } = adapter;
  const bulk = symmyBulkOwnerOperationOf(operation.entrypointKey);
  return bulkRecovery === undefined || bulk?.singleActionKey !== 'commerce.pricing.define-price'
    ? adapter
    : {
        ...adapter,
        bulk: {
          ...bulkRecovery,
          call: (claimed) => symmyBulkOwnerCall(bulk, claimed).pipe(Effect.mapError(symmyJobWorkerUnavailable)),
          itemLimit: 8,
          resolve: ({ effect }) => Effect.succeed(effect),
        },
      };
};
const nextReleaseAdaptersLive = Layer.effect(
  SymmyEffectAdapters,
  Effect.gen(function* startPriceCalls() {
    const { adapters } = yield* SymmyEffectAdapters;
    return { adapters: adapters.map(startsPriceCalls) };
  }),
).pipe(Layer.provide(SymmyEffectAdaptersLive));

const privacyDispatchGatewayLive = Layer.effect(
  SymmyJobPrivacyDispatchGateway,
  Effect.gen(function* bindPrivacyDispatchTransport() {
    const crypto = yield* SecureRandom.SecureRandom;
    const httpClient = yield* HttpClient.HttpClient;
    const operations = yield* symmyJobPrivacyDispatchGatewayService();
    return SymmyJobPrivacyDispatchGateway.of({
      execute: (handoff, context) =>
        operations
          .execute(handoff, context)
          .pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
      load: (handoff, context) =>
        operations
          .load(handoff, context)
          .pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
      report: (outcome, context) =>
        operations
          .report(outcome, context)
          .pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
    });
  }),
);
const requestInitLive = Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' });

/** The composition of `verticals/symmy-integration/src/worker-host/entry.ts` with those adapters. */
export const outboxWorkerEntry = defineOutboxWorkerEntry({
  claimOwnerPrefix: 'integration.symmy-outbox-worker',
  expectedDeployment: ultramodernApiMarker,
  layer: Layer.merge(
    ActiveApplicationCompositionConfigLive.pipe(
      Layer.provide(
        ActiveApplicationCompositionSourceLive.pipe(
          Layer.provide(FetchHttpClient.layer.pipe(Layer.provide(requestInitLive))),
        ),
      ),
    ),
    outboxWorkerLayer,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        nextReleaseAdaptersLive,
        SymmyWorkerIdentityLive,
        SymmyJobExecutionPersistenceLive,
        SymmyJobNotificationLive,
        SymmyJobNotificationStoreLive,
      ),
    ),
    Layer.provide(symmyWorkerStaffWritersLive),
    Layer.provideMerge(privacyDispatchGatewayLive),
    Layer.provideMerge(SymmyCatalogPricingInventoryAdaptersLive),
    Layer.provideMerge(SymmyPartyCommerceAdaptersLive),
    Layer.provideMerge(SymmyPolicyFixtureAdaptersLive),
    Layer.provideMerge(OutboxWorkerTenantScopeLive),
    Layer.provide(SystemPrincipalContextResolverLive),
    Layer.provide(outboxWorkerRepositoryLive),
    Layer.provide(outboxWorkerCorePersistenceLive),
    Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.worker)),
    Layer.provide(outboxWorkerDatabaseConfigLive),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(requestInitLive),
  ),
  ownerRegistration: symmyIntegrationBackendRegistration,
  registrations: outboxWorkers,
  subscriptions: extractOutboxWorkerSubscriptions(outboxWorkers),
});
