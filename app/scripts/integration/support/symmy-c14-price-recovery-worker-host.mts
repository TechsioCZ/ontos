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

import { ultramodernApiMarker } from '../../../verticals/symmy-integration/shared/ultramodern-build.ts';
import { SymmyCatalogPricingInventoryAdaptersLive } from '../../../verticals/symmy-integration/src/services/symmy-catalog-pricing-inventory-adapters.ts';
import type { SymmyEffectAdapter } from '../../../verticals/symmy-integration/src/services/symmy-effect-adapters.service.ts';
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
 * Symmy's worker host as the release before this one composes it: it ends the bulk price and product creation calls it finds and starts none.
 * The one thing substituted is that each of those adapters opens no such call. How it ends one is the code both share.
 */
const onlyEndsPriceCalls = (adapter: SymmyEffectAdapter): SymmyEffectAdapter => {
  const { bulk, ...alone } = adapter;
  return bulk === undefined ||
    !['commerce.pricing.define-price', 'commerce.catalog.create-product'].includes(adapter.operation.entrypointKey)
    ? adapter
    : { ...alone, bulkRecovery: { actionKey: bulk.actionKey, send: bulk.send } };
};
const previousReleaseAdaptersLive = Layer.effect(
  SymmyEffectAdapters,
  Effect.gen(function* endPriceCalls() {
    const { adapters } = yield* SymmyEffectAdapters;
    return { adapters: adapters.map(onlyEndsPriceCalls) };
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
        previousReleaseAdaptersLive,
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
