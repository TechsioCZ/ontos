import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { partyRegistryBackendRegistration } from '../vertical.runtime-declaration.ts';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import {
  ActionAuthorizationPreflightDatabaseLive,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  CoreSearchProjectionStoreLive,
  CoreSearchQueryRuntimeLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
  makeActionRuntimeLive,
} from '@app/core-runtime';
import type {
  ActionRuntime,
  DatabaseConfig,
  DatabaseConnectionError,
  DatabaseIdentityEnrollmentContext,
  ReadRuntime,
} from '@app/core-runtime';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import type {
  AccessDecisionGate,
  AccessDecisionLog,
  AccessIntent,
  AccessPrincipalKindSource,
  DecisionCheck,
  LegalEntityCandidates,
} from '@app/core-runtime/access/enforcement';
import {
  ActionPermissionLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { Layer } from '@modern-js/bff-effect/effect-edge';
import type { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { AresSubjectServiceLive } from '../src/integrations/ares/ares-subject.service.ts';
import { PartySearchProjectionGatewayLive } from '../src/search/parties.provider.ts';
import { PartyItemSavepointsLive } from '../src/services/party-item-savepoints.service.ts';
import { partyStaffIndexUnit } from '../src/search/party.staff-index.ts';
import { ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import { partyRegistryStaffSearchDeployment } from '../src/staff-search.registrations.ts';

/** The request host's Core pool, stated once: every Core persistence layer of the host opens it. */
export const partyRegistryCorePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const tenantModuleStateServiceLive = TenantModuleStateServiceLive.pipe(Layer.provide(partyRegistryCorePersistenceLive));
const moduleStateGateLive = ModuleStateGateLive.pipe(Layer.provide(tenantModuleStateServiceLive));
const readRuntimeDependenciesLive = Layer.mergeAll(
  partyRegistryCorePersistenceLive,
  ContextAccessLive,
  ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive)),
  OperationalScopeResolverLive.pipe(Layer.provide(Layer.mergeAll(partyRegistryCorePersistenceLive, ContextAccessLive))),
);
type PartyRegistryAccessRequirements =
  | AccessDecisionGate
  | AccessDecisionLog
  | AccessIntent
  | AccessPrincipalKindSource
  | SecureRandom.SecureRandom
  | DatabaseConfig
  | DatabaseIdentityEnrollmentContext
  | DecisionCheck
  | LegalEntityCandidates;

const nativeCompositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(
  Layer.provide(
    FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
    ),
  ),
);
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(nativeCompositionSourceLive),
);
/** The module route's fetch client: no cache, no redirect, so the delegated credential reaches only the named provider. */
const moduleCallHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
export const partyRegistryReadRuntimeLive: Layer.Layer<
  ReadRuntime,
  DatabaseConnectionError,
  PartyRegistryAccessRequirements
> = makeReadRuntimeLive(ultramodernDeliveryUnit, partyRegistryBackendRegistration).pipe(
  Layer.provide(readRuntimeDependenciesLive),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, moduleCallHttpClientLive)))),
);

const actionRuntimeDependenciesLive = Layer.mergeAll(
  partyRegistryCorePersistenceLive,
  activeApplicationCompositionLive,
  ActionRepositoryLive,
  ActionPermissionLive,
  ContextAccessLive,
  moduleStateGateLive,
  ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive)),
  OperationalScopeResolverLive.pipe(Layer.provide(Layer.mergeAll(partyRegistryCorePersistenceLive, ContextAccessLive))),
);
export const partyRegistryOwnerActionApprovalsLive = makeOwnerActionApprovalsLive(
  ultramodernDeliveryUnit,
  partyRegistryBackendRegistration,
).pipe(Layer.provide(actionRuntimeDependenciesLive));
export const partyRegistryActionRuntimeLive: Layer.Layer<
  ActionRuntime,
  DatabaseConnectionError,
  PartyRegistryAccessRequirements
> = makeActionRuntimeLive(ultramodernDeliveryUnit, partyRegistryBackendRegistration).pipe(
  Layer.provide(actionRuntimeDependenciesLive),
);

/**
 * The OntOS Search staff writers bound to Party Registry. Every Party-changing Action requires them
 * (its handler requirement), so the hosts running those Actions provide them to the Action handlers.
 */
export const partyRegistryStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: partyRegistryStaffSearchDeployment,
  writerModuleKey: partyStaffIndexUnit.writerModuleKey,
});

/** The savepoints of a bulk Action's items, on the Core pool its Action runtime holds the transaction on. */
export const partyRegistryItemSavepointsLive = PartyItemSavepointsLive.pipe(
  Layer.provide(ActionAuthorizationPreflightDatabaseLive),
  Layer.provide(partyRegistryCorePersistenceLive),
);

export const partyRegistryAresSubjectServiceLive = AresSubjectServiceLive.pipe(Layer.provide(FetchHttpClient.layer));

const coreSearchQueryRuntimeLive = CoreSearchQueryRuntimeLive.pipe(
  Layer.provide(CoreSearchProjectionStoreLive),
  Layer.provide(partyRegistryCorePersistenceLive),
);
export const partyRegistrySearchProjectionGatewayLive = PartySearchProjectionGatewayLive.pipe(
  Layer.provide(coreSearchQueryRuntimeLive),
);
