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
import { Config, Context, Effect, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { ultramodernApiMarker } from '../../../verticals/symmy-integration/shared/ultramodern-build.ts';
import { SymmyCatalogPricingInventoryAdaptersLive } from '../../../verticals/symmy-integration/src/services/symmy-catalog-pricing-inventory-adapters.ts';
import type { SymmyEffectAdapter } from '../../../verticals/symmy-integration/src/services/symmy-effect-adapters.service.ts';
import { symmyJobWorkerUnavailable } from '../../../verticals/symmy-integration/src/services/symmy-job-worker-error.ts';
import { SymmyEffectAdapters } from '../../../verticals/symmy-integration/src/services/symmy-job-worker.service.ts';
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
  outboxWorkerOwnerServicesLive,
  outboxWorkerRepositoryLive,
  symmyWorkerStaffWritersLive,
} from '../../../verticals/symmy-integration/src/worker-host/layer.ts';
import { outboxWorkers } from '../../../verticals/symmy-integration/src/workers/index.ts';
import { symmyIntegrationBackendRegistration } from '../../../verticals/symmy-integration/vertical.runtime-declaration.ts';

/** The deployed sender with a crash injected at a real request or reply boundary. */
const startsCatalogCreates = (adapter: SymmyEffectAdapter): SymmyEffectAdapter => {
  const { bulk, operation } = adapter;
  if (operation.entrypointKey !== 'commerce.catalog.create-product' || bulk === undefined) {
    return adapter;
  }
  // Hold just after the durable pin (before any HTTP call), or after Catalog answered but before the ledger hears it.
  const lost = Effect.sync(() => process.stdout.write('CATALOG_CREATE_LOST\n')).pipe(Effect.andThen(Effect.never));
  return {
    ...adapter,
    bulk: {
      ...bulk,
      send: (input) =>
        Effect.gen(function* loseCatalogCall() {
          const reply = yield* Config.Boolean('ONTOS_C14_CATALOG_LOSE_REPLY').pipe(
            Effect.mapError(symmyJobWorkerUnavailable),
          );
          if (reply) {
            yield* bulk.send(input);
            return yield* lost;
          }
          return yield* bulk.send({
            ...input,
            recordOwnerRequest: (identity) => input.recordOwnerRequest(identity).pipe(Effect.andThen(lost)),
          });
        }),
    },
  };
};
const nextReleaseServices = outboxWorkerOwnerServicesLive.pipe(
  Layer.flatMap((services) => {
    const { adapters } = Context.get(services, SymmyEffectAdapters);
    return Layer.succeedContext(
      Context.add(services, SymmyEffectAdapters, { adapters: adapters.map(startsCatalogCreates) }),
    );
  }),
);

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
    Layer.provideMerge(nextReleaseServices),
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
