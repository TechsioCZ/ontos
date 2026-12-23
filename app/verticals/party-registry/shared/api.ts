import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
/* eslint-disable oxc/no-barrel-file -- The published Effect API entrypoint composes and exports all governed owner contracts. expires: 2026-12-31. */
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { Brand, identity } from 'effect';

// <generated-governed-http-api-imports>
import { AresLookupApi } from './apis/ares-lookup.ts';
import { ContactPointCounterpartyLinkApi } from './apis/contact-point-counterparty-link.ts';
import { ContactPointOriginalEmailApi } from './apis/contact-point-original-email.ts';
import { CounterpartiesSearchApi } from './apis/counterparties-search.ts';
import { CounterpartyCurrentApi } from '@app/party-registry-currentness-contracts/counterparty-current';
import { CounterpartyMigrationCorrelationApi } from './apis/counterparty-migration-correlation.ts';
import { CounterpartyOrganizationIcoFactsApi } from './apis/counterparty-organization-ico-facts.ts';
import { CounterpartyReadApi } from './apis/counterparty-read.ts';
import { CounterpartyRoleHistoryApi } from './apis/counterparty-role-history.ts';
import { DuplicateCandidateDetailApi } from './apis/duplicate-candidate-detail.ts';
import { ExecutePrivacyMeasureActionApi } from './apis/execute-privacy-measure-action.ts';
import { FenceLegacyIcoAuthorityActionApi } from './apis/fence-legacy-ico-authority-action.ts';
import { GuestPartyResolutionApi } from './apis/guest-party-resolution.ts';
import { LegacyIcoInventoryApi } from './apis/legacy-ico-inventory.ts';
import { OrganizationBusinessNameExportApi } from './apis/organization-business-name-export.ts';
import { OrganizationEngagementProfileApi } from './apis/organization-engagement-profile.ts';
import { OrganizationIcoFactsApi } from './apis/organization-ico-facts.ts';
import { OrganizationRecordFactsApi } from './apis/organization-record-facts.ts';
import { PartiesSearchApi } from './apis/parties-search.ts';
import { PartyContactPointDetailApi } from './apis/party-contact-point-detail.ts';
import { PartyContactPointsApi } from './apis/party-contact-points.ts';
import { PartyCorrectionApi } from './apis/party-correction.ts';
import { PartyDetailApi } from './apis/party-detail.ts';
import { PartyMatchApi } from './apis/party-match.ts';
import { PartyMatchDecisionApi } from './apis/party-match-decision.ts';
import { PartyMergeReadinessApi } from './apis/party-merge-readiness.ts';
import { PartyOfficialIdentifierDetailApi } from './apis/party-official-identifier-detail.ts';
import { PartyOfficialIdentifierHistoryApi } from './apis/party-official-identifier-history.ts';
import { PartyRelationshipDetailApi } from './apis/party-relationship-detail.ts';
import { PartySourceEffectReceiptApi } from './apis/party-source-effect-receipt.ts';
import { PersonEngagementProfileApi } from './apis/person-engagement-profile.ts';
import { PrivacyMeasureExecutionApi } from './apis/privacy-measure-execution.ts';
import { SourceContactPointsApi } from './apis/source-contact-points.ts';
import { SourceCounterpartyAdmissionApi } from './apis/source-counterparty-admission.ts';
import { SourcePartySearchApi } from './apis/source-party-search.ts';
import { SourcePersonAdmissionApi } from './apis/source-person-admission.ts';
import { SourceProfileExportApi } from './apis/source-profile-export.ts';
// </generated-governed-http-api-imports>
import { partyRegistryCommandRecoveryApi, partyRegistryCommandsApi } from './command-api.ts';
import { organizationEngagementMutationApi, personEngagementMutationApi } from './engagement-profile-api.ts';

export * from './command-api.ts';
export * from './engagement-profile-api.ts';

export * from './apis/ares-lookup.ts';
export * from './apis/counterparties-search.ts';
export * from './apis/counterparty-read.ts';
export * from './apis/counterparty-role-history.ts';
export * from './apis/duplicate-candidate-detail.ts';
export * from './apis/guest-party-resolution.ts';
export * from './apis/parties-search.ts';
export * from './apis/party-contact-point-detail.ts';
export * from './apis/party-contact-points.ts';
export * from './apis/party-correction.ts';
export * from './apis/party-detail.ts';
export * from './apis/party-match-decision.ts';
export * from './apis/party-match.ts';
export * from './apis/party-merge-readiness.ts';
export * from './apis/party-official-identifier-detail.ts';
export * from './apis/party-official-identifier-history.ts';
export * from './apis/party-relationship-detail.ts';
export * from './apis/execute-privacy-measure-action.ts';
export * from './apis/privacy-measure-execution.ts';

const AppIdSchema = Schema.String.pipe(Schema.brand('AppId'));
const UnitIdSchema = Schema.String.pipe(Schema.brand('UnitId'));
type AppId = typeof AppIdSchema.Type;
type UnitId = typeof UnitIdSchema.Type;

export const partyRegistryAppIdFromString = Brand.nominal<AppId>();
export const partyRegistryUnitIdFromString = Brand.nominal<UnitId>();

export const partyRegistryMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  appId: AppIdSchema,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
  unitId: UnitIdSchema,
});

export type PartyRegistryMarker = typeof partyRegistryMarkerSchema.Type;

export const partyRegistryReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: partyRegistryMarkerSchema,
});

export type PartyRegistryReadiness = typeof partyRegistryReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const partyRegistryFoundationApi = HttpApi.make('PartyRegistryFoundationApi').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/party-registry/readiness', {
      success: partyRegistryReadinessSchema,
    }),
  ),
);

// PartyMatch remains a read-only UX preview; durable matching is the explicit matchParty command.
export const partyRegistryApi = HttpApi.make('PartyRegistryApi')
  .addHttpApi(partyRegistryFoundationApi)
  .addHttpApi(partyRegistryCommandsApi)
  .addHttpApi(partyRegistryCommandRecoveryApi)
  .addHttpApi(organizationEngagementMutationApi)
  .addHttpApi(personEngagementMutationApi)
  .annotate(HttpApi.HeadersParseOptions, { onExcessProperty: 'ignore' })
  // <generated-governed-http-api-additions>
  .addHttpApi(AresLookupApi)
  .addHttpApi(ContactPointCounterpartyLinkApi)
  .addHttpApi(ContactPointOriginalEmailApi)
  .addHttpApi(CounterpartiesSearchApi)
  .addHttpApi(CounterpartyCurrentApi)
  .addHttpApi(CounterpartyMigrationCorrelationApi)
  .addHttpApi(CounterpartyOrganizationIcoFactsApi)
  .addHttpApi(CounterpartyReadApi)
  .addHttpApi(CounterpartyRoleHistoryApi)
  .addHttpApi(DuplicateCandidateDetailApi)
  .addHttpApi(ExecutePrivacyMeasureActionApi)
  .addHttpApi(FenceLegacyIcoAuthorityActionApi)
  .addHttpApi(GuestPartyResolutionApi)
  .addHttpApi(LegacyIcoInventoryApi)
  .addHttpApi(OrganizationBusinessNameExportApi)
  .addHttpApi(OrganizationEngagementProfileApi)
  .addHttpApi(OrganizationIcoFactsApi)
  .addHttpApi(OrganizationRecordFactsApi)
  .addHttpApi(PartiesSearchApi)
  .addHttpApi(PartyContactPointDetailApi)
  .addHttpApi(PartyContactPointsApi)
  .addHttpApi(PartyCorrectionApi)
  .addHttpApi(PartyDetailApi)
  .addHttpApi(PartyMatchApi)
  .addHttpApi(PartyMatchDecisionApi)
  .addHttpApi(PartyMergeReadinessApi)
  .addHttpApi(PartyOfficialIdentifierDetailApi)
  .addHttpApi(PartyOfficialIdentifierHistoryApi)
  .addHttpApi(PartyRelationshipDetailApi)
  .addHttpApi(PartySourceEffectReceiptApi)
  .addHttpApi(PersonEngagementProfileApi)
  .addHttpApi(PrivacyMeasureExecutionApi)
  .addHttpApi(SourceContactPointsApi)
  .addHttpApi(SourceCounterpartyAdmissionApi)
  .addHttpApi(SourcePartySearchApi)
  .addHttpApi(SourcePersonAdmissionApi)
  .addHttpApi(SourceProfileExportApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const partyRegistryOperationContexts = {
  aresLookup: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/ares-lookup',
    routePath: '/reads/ares-lookup',
  }),
  counterpartiesSearch: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/party.registry/search/counterparties',
    routePath: '/party.registry/search/counterparties',
  }),
  counterpartyRead: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/counterparty-read',
    routePath: '/reads/counterparty-read',
  }),
  counterpartyRoleHistory: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/counterparty-role-history',
    routePath: '/reads/counterparty-role-history',
  }),
  duplicateCandidateDetail: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/duplicate-candidate-detail',
    routePath: '/reads/duplicate-candidate-detail',
  }),
  guestPartyResolution: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/guest-party-resolution',
    routePath: '/reads/guest-party-resolution',
  }),
  partiesSearch: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/party.registry/search/parties',
    routePath: '/party.registry/search/parties',
  }),
  partyContactPointDetail: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-contact-point-detail',
    routePath: '/reads/party-contact-point-detail',
  }),
  partyContactPoints: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-contact-points',
    routePath: '/reads/party-contact-points',
  }),
  partyCorrection: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-correction',
    routePath: '/reads/party-correction',
  }),
  partyDetail: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-detail',
    routePath: '/reads/party-detail',
  }),
  partyMatch: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-match',
    routePath: '/reads/party-match',
  }),
  partyMatchDecision: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-match-decision',
    routePath: '/reads/party-match-decision',
  }),
  partyMergeReadiness: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-merge-readiness',
    routePath: '/reads/party-merge-readiness',
  }),
  partyOfficialIdentifierDetail: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-official-identifier-detail',
    routePath: '/reads/party-official-identifier-detail',
  }),
  partyOfficialIdentifierHistory: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-official-identifier-history',
    routePath: '/reads/party-official-identifier-history',
  }),
  partyRelationshipDetail: createMicroVerticalOperationContext({
    method: 'POST',
    operationId: 'PartyRegistryApi:/reads/party-relationship-detail',
    routePath: '/reads/party-relationship-detail',
  }),
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'PartyRegistryApi:/party-registry/readiness',
    routePath: '/party-registry/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const partyRegistryApiContract = {
  apiPrefix: '/party-registry-api',
  basePath: '/party-registry-api/party-registry',
  ownerId: 'party-registry',
  readinessPath: '/party-registry-api/party-registry/readiness',
} as const;

export * from './apis/party-source-effect-receipt.ts';

export * from './apis/counterparty-migration-correlation.ts';

export * from './apis/legacy-ico-inventory.ts';

export * from './apis/fence-legacy-ico-authority-action.ts';
// Both proposal-capable Actions re-export Core's accepted-proposal schema; the module API names Core's one directly.
export { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';

export * from './apis/source-contact-points.ts';
export * from './apis/source-person-admission.ts';

export * from './apis/source-profile-export.ts';

export * from './apis/source-counterparty-admission.ts';

export * from './apis/organization-ico-facts.ts';

export * from './apis/counterparty-organization-ico-facts.ts';

export * from './apis/organization-record-facts.ts';
export * from './apis/organization-business-name-export.ts';
