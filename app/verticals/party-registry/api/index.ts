import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import { makeDatabaseConfigLive, PARTY_REGISTRY_REQUEST_IDENTITY } from '@app/core-runtime';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import type { ActionRuntime, ReadRuntime, GatewayAssertionRedemptionService } from '@app/core-runtime';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { HttpRouter, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime, EffectRuntimeLayer } from '@modern-js/bff-effect/effect-edge';
import { PgClient } from '@effect/sql-pg';
import { Layer as GovernedReadLayer, References, Schema, Tracer, Logger } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { FetchHttpClient } from 'effect/http';

import { partyRegistryApi } from '../shared/api.ts';
import { ultramodernApiMarker } from '../shared/ultramodern-build.ts';
import type { PartySearchProjectionGateway } from '../shared/domain/search-projection-gateway.ts';
import type { AresSubjectService } from '../src/integrations/ares/ares-subject.service.ts';
import { ActionPrincipalVerifierLive } from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// <generated-governed-http-handler-imports>
import { aresLookupReadApiLive } from './ares-lookup-read-server.ts';
import { contactPointCounterpartyLinkReadApiLive } from './contact-point-counterparty-link-read-server.ts';
import { contactPointOriginalEmailReadApiLive } from './contact-point-original-email-read-server.ts';
import { counterpartiesReadApiLive } from './counterparties-search-server.ts';
import { counterpartyCurrentReadApiLive } from './counterparty-current-read-server.ts';
import { counterpartyMigrationCorrelationReadApiLive } from './counterparty-migration-correlation-read-server.ts';
import { counterpartyOrganizationIcoFactsReadApiLive } from './counterparty-organization-ico-facts-read-server.ts';
import { counterpartyReadReadApiLive } from './counterparty-read-read-server.ts';
import { counterpartyRoleHistoryReadApiLive } from './counterparty-role-history-read-server.ts';
import { duplicateCandidateDetailReadApiLive } from './duplicate-candidate-detail-read-server.ts';
import { executePrivacyMeasureActionApiLive } from './execute-privacy-measure-action-server.ts';
import { fenceLegacyIcoAuthorityActionApiLive } from './fence-legacy-ico-authority-action-server.ts';
import { guestPartyResolutionReadApiLive } from './guest-party-resolution-read-server.ts';
import { legacyIcoInventoryReadApiLive } from './legacy-ico-inventory-read-server.ts';
import { organizationBusinessNameExportReadApiLive } from './organization-business-name-export-read-server.ts';
import { organizationIcoFactsReadApiLive } from './organization-ico-facts-read-server.ts';
import { organizationRecordFactsReadApiLive } from './organization-record-facts-read-server.ts';
import { partySourceEffectReceiptReadApiLive } from './party-source-effect-receipt-read-server.ts';
import { privacyMeasureExecutionReadApiLive } from './privacy-measure-execution-read-server.ts';
import { sourceContactPointsReadApiLive } from './source-contact-points-read-server.ts';
import { sourceCounterpartyAdmissionReadApiLive } from './source-counterparty-admission-read-server.ts';
import { sourcePartySearchReadApiLive } from './source-party-search-read-server.ts';
import { sourcePersonAdmissionReadApiLive } from './source-person-admission-read-server.ts';
import { sourceProfileExportReadApiLive } from './source-profile-export-read-server.ts';
// </generated-governed-http-handler-imports>
import { engagementProfileApiHandlersLive } from './engagement-profile-server.ts';
import { organizationEngagementProfileReadApiLive } from './organization-engagement-profile-read-server.ts';
import { partiesReadApiLive } from './parties-search-server.ts';
import { partyRegistryCommandRecoveryLive, partyRegistryCommandsLive } from './party-command-server.ts';
import { partyContactPointDetailReadApiLive } from './party-contact-point-detail-read-server.ts';
import { partyContactPointsReadApiLive } from './party-contact-points-read-server.ts';
import { partyCorrectionReadApiLive } from './party-correction-read-server.ts';
import { partyDetailReadApiLive } from './party-detail-read-server.ts';
import { partyMatchDecisionReadApiLive } from './party-match-decision-read-server.ts';
import { partyMatchReadApiLive } from './party-match-read-server.ts';
import { partyMergeReadinessReadApiLive } from './party-merge-readiness-read-server.ts';
import { partyOfficialIdentifierDetailReadApiLive } from './party-official-identifier-detail-read-server.ts';
import { partyOfficialIdentifierHistoryReadApiLive } from './party-official-identifier-history-read-server.ts';
import { partyRegistryFoundationLive } from './party-registry-foundation.ts';
import {
  partyRegistryActionRuntimeLive,
  partyRegistryAresSubjectServiceLive,
  partyRegistryCorePersistenceLive,
  partyRegistryReadRuntimeLive,
  partyRegistrySearchProjectionGatewayLive,
  partyRegistryStaffWritersLive,
} from './party-registry-production-layers.ts';
import { partyRelationshipDetailReadApiLive } from './party-relationship-detail-read-server.ts';
import { personEngagementProfileReadApiLive } from './person-engagement-profile-read-server.ts';
import {
  partyRegistryCorsAllowedHeaders,
  partyRegistryCorsAllowedMethods,
  partyRegistryCorsAllowedOrigins,
  resolvePartyRegistryShellOrigin,
} from './read-server-support.ts';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';

export { partyRegistryFoundationLive } from './party-registry-foundation.ts';

declare const ULTRAMODERN_SHELL_ORIGIN: unknown;

const readShellOrigin = () => {
  let configuredShellOrigin: unknown;
  try {
    configuredShellOrigin = ULTRAMODERN_SHELL_ORIGIN;
  } catch {
    configuredShellOrigin = undefined;
  }
  return resolvePartyRegistryShellOrigin(
    Schema.is(Schema.String)(configuredShellOrigin) ? configuredShellOrigin : undefined,
  );
};
const shellOrigin = readShellOrigin();

const partyRegistryDatabaseConfigLive = makeDatabaseConfigLive(PARTY_REGISTRY_REQUEST_IDENTITY);

const gatewayAssertionRedemptionLive = GatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(partyRegistryDatabaseConfigLive, Reactivity.layer)),
);
const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);

const accessEnforcementLive = AccessDecisionLive.pipe(
  Layer.provideMerge(AccessEnforcementPortsLive),
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(partyRegistryCorePersistenceLive),
  Layer.provide(partyRegistryDatabaseConfigLive),
  Layer.provide(nodeCryptoLayer),
);
const productionReadRuntimeLive = partyRegistryReadRuntimeLive.pipe(
  Layer.provide(Layer.mergeAll(partyRegistryDatabaseConfigLive, nodeCryptoLayer, accessEnforcementLive)),
);
const productionSearchProjectionGatewayLive = partyRegistrySearchProjectionGatewayLive.pipe(
  Layer.provide(partyRegistryDatabaseConfigLive),
);
const productionActionRuntimeLive = partyRegistryActionRuntimeLive.pipe(
  Layer.provide(Layer.mergeAll(partyRegistryDatabaseConfigLive, nodeCryptoLayer, accessEnforcementLive)),
);

type PartyRegistryApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  aresSubjectService: Layer.Layer<AresSubjectService, Layer.Error<typeof partyRegistryAresSubjectServiceLive>>,
  searchProjectionGateway: Layer.Layer<
    PartySearchProjectionGateway,
    Layer.Error<typeof productionSearchProjectionGatewayLive>
  >,
  actionRuntime: Layer.Layer<ActionRuntime, Layer.Error<typeof productionActionRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof gatewayAssertionRedemptionLive>
  >,
];

type PartyRegistryApiRuntime = EffectBffDefinition<typeof partyRegistryApi, EffectRuntimeLayer> &
  EffectBffRuntime<typeof partyRegistryApi, EffectRuntimeLayer>;

export const makePartyRegistryApiRuntime: (...args: PartyRegistryApiRuntimeArguments) => PartyRegistryApiRuntime = (
  ...args
) => {
  const [
    governedReadRuntimeLive,
    aresSubjectService,
    searchProjectionGateway,
    governedActionRuntimeLive,
    gatewayAssertionRedemption,
  ] = args;
  const actionPrincipalVerifierLive = ActionPrincipalVerifierLive.pipe(Layer.provide(governedActionRuntimeLive));
  const apiHandlersLive = Layer.mergeAll(
    partyRegistryFoundationLive,
    partyRegistryCommandsLive.pipe(Layer.provide(governedActionRuntimeLive)),
    partyRegistryCommandRecoveryLive.pipe(Layer.provide(governedActionRuntimeLive)),
    engagementProfileApiHandlersLive.pipe(Layer.provide(governedActionRuntimeLive)),
    // <generated-governed-http-handler-layers>
    aresLookupReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive), Layer.provide(aresSubjectService)),
    contactPointCounterpartyLinkReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    contactPointOriginalEmailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartiesReadApiLive.pipe(
      GovernedReadLayer.provide(governedReadRuntimeLive),
      Layer.provide(searchProjectionGateway),
    ),
    counterpartyCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyMigrationCorrelationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyOrganizationIcoFactsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyReadReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyRoleHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    duplicateCandidateDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    executePrivacyMeasureActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    fenceLegacyIcoAuthorityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    guestPartyResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    legacyIcoInventoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    organizationBusinessNameExportReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    organizationEngagementProfileReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    organizationIcoFactsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    organizationRecordFactsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partiesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive), Layer.provide(searchProjectionGateway)),
    partyContactPointDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partyContactPointsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partyCorrectionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partyDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partyMatchDecisionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partyMatchReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partyMergeReadinessReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partyOfficialIdentifierDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partyOfficialIdentifierHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partyRelationshipDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    partySourceEffectReceiptReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    personEngagementProfileReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    privacyMeasureExecutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sourceContactPointsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sourceCounterpartyAdmissionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sourcePartySearchReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sourcePersonAdmissionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sourceProfileExportReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(
    Layer.provide(
      Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption, partyRegistryStaffWritersLive),
    ),
  );
  const resolvedApiHandlersLive = apiHandlersLive.pipe(
    Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, nodeCryptoLayer)),
    Layer.provide(
      ActiveApplicationCompositionSourceLive.pipe(
        Layer.provide(
          FetchHttpClient.layer.pipe(
            Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
          ),
        ),
      ),
    ),
    Layer.provide(runtimeObservabilityLive),
    Layer.orDie,
  );
  const transportLive = HttpRouter.cors({
    allowedHeaders: [...partyRegistryCorsAllowedHeaders],
    allowedMethods: [...partyRegistryCorsAllowedMethods],
    allowedOrigins: [...partyRegistryCorsAllowedOrigins(shellOrigin)],
    maxAge: 600,
  });

  return assembleEffectBffRuntime({
    api: partyRegistryApi,
    handlers: resolvedApiHandlersLive,
    transport: Layer.mergeAll(transportLive, requestTelemetryMiddleware).pipe(
      Layer.provideMerge(runtimeObservabilityLive),
    ),
  });
};

const apiRuntime: PartyRegistryApiRuntime = makePartyRegistryApiRuntime(
  productionReadRuntimeLive,
  partyRegistryAresSubjectServiceLive,
  productionSearchProjectionGatewayLive,
  productionActionRuntimeLive,
  gatewayAssertionRedemptionLive,
);

export default apiRuntime;
