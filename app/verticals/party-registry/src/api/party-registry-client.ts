/* eslint-disable oxc/no-barrel-file -- The published client entrypoint must aggregate the governed generated operation clients. expires: 2026-12-31. */
import { Effect } from '@modern-js/bff-effect/effect-client';
import type { HttpClientError, Schema } from '@modern-js/bff-effect/effect-client';

import { partyRegistryOperationContexts } from '../../shared/api.ts';
import type { PartyRegistryReadiness } from '../../shared/api.ts';

import { executeAresLookup } from './ares-lookup-client.ts';
import { loadCounterpartiesClient } from './counterparties-search-client.ts';
import { executeCounterpartyRead } from './counterparty-read-client.ts';
import { executeCounterpartyRoleHistory } from './counterparty-role-history-client.ts';
import { executeDuplicateCandidateDetail } from './duplicate-candidate-detail-client.ts';
import { executeGuestPartyResolution } from './guest-party-resolution-client.ts';
import { loadPartiesClient } from './parties-search-client.ts';
import { executePartyContactPointDetail } from './party-contact-point-detail-client.ts';
import { executePartyContactPoints } from './party-contact-points-client.ts';
import { executePartyCorrection } from './party-correction-client.ts';
import { executePartyDetail } from './party-detail-client.ts';
import { executePartyMatch } from './party-match-client.ts';
import { executePartyMatchDecision } from './party-match-decision-client.ts';
import { executePartyMergeReadiness } from './party-merge-readiness-client.ts';
import { executePartyOfficialIdentifierDetail } from './party-official-identifier-detail-client.ts';
import { executePartyOfficialIdentifierHistory } from './party-official-identifier-history-client.ts';
import { createPartyRegistryHttpClient } from './party-registry-http-client.ts';
import type { PartyRegistryHttpClientOptions } from './party-registry-http-client.ts';
import { executePartyRelationshipDetail } from './party-relationship-detail-client.ts';

// Public response and problem schemas travel with the generated client aggregate. Consumers must
// use this published client subpath; the owner API barrel remains private to the deployment.
export {
  CounterpartyReadResponseSchema,
  CounterpartyReadUnavailableProblemSchema,
  GuestPartyResolutionAuthenticationProblemSchema,
  GuestPartyResolutionForbiddenProblemSchema,
  GuestPartyResolutionInternalProblemSchema,
  GuestPartyResolutionInvalidProblemSchema,
  GuestPartyResolutionNotFoundProblemSchema,
  GuestPartyResolutionPolicyConflictProblemSchema,
  GuestPartyResolutionPolicyProblemSchema,
  GuestPartyResolutionResponseSchema,
  GuestPartyResolutionUnavailableProblemSchema,
  PartyContactPointDetailAuthenticationProblemSchema,
  PartyContactPointDetailForbiddenProblemSchema,
  PartyContactPointDetailInternalProblemSchema,
  PartyContactPointDetailInvalidProblemSchema,
  PartyContactPointDetailNotFoundProblemSchema,
  PartyContactPointDetailPolicyConflictProblemSchema,
  PartyContactPointDetailPolicyProblemSchema,
  PartyContactPointDetailResponseSchema,
  PartyContactPointDetailUnavailableProblemSchema,
  PartyDetailResponseSchema,
} from '../../shared/api.ts';
export type { PartyDetailResponse } from '../../shared/api.ts';

export * from './ares-lookup-client.ts';
export * from './contact-point-counterparty-link-client.ts';
export * from './contact-point-original-email-client.ts';
export * from './counterparties-search-client.ts';
export * from './counterparty-read-client.ts';
export * from './counterparty-role-history-client.ts';
export * from './duplicate-candidate-detail-client.ts';
export * from './engagement-profile-client.ts';
export * from './guest-party-resolution-client.ts';
export * from './organization-engagement-profile-client.ts';
export * from './person-engagement-profile-client.ts';
export * from './parties-search-client.ts';
export * from './party-contact-point-detail-client.ts';
export * from './party-contact-points-client.ts';
export * from './party-correction-client.ts';
export * from './party-detail-client.ts';
export * from './party-match-decision-client.ts';
export * from './party-match-client.ts';
export * from './party-merge-readiness-client.ts';
export * from './party-official-identifier-detail-client.ts';
export * from './party-official-identifier-history-client.ts';
export * from './party-relationship-detail-client.ts';
export * from './privacy-measure-execution-client.ts';
export * from './party-command-client.ts';
// <generated-action-http-client-exports>
export * from './execute-privacy-measure-action-client.ts';
export * from './fence-legacy-ico-authority-action-client.ts';
// </generated-action-http-client-exports>
export {
  AresApplySelectionInvalid,
  applyAresObservation,
  deriveAresCorrectionReviewHandoffs,
  prefillPartyCandidateFromAres,
} from './action-gateway.ts';
export type {
  AresCanonicalFactEvidence,
  AresCorrectionReviewHandoff,
  AresAppliedAction,
  AresApplyOptions,
  AresApplyOutcome,
  AresApplyRequest,
  AresApplySelection,
  PartyRegistryStandardActionInvoker,
} from './action-gateway.ts';
export { Effect } from '@modern-js/bff-effect/effect-client';

export interface PartyRegistryClient {
  readonly executeAresLookup: typeof executeAresLookup;
  readonly loadCounterpartiesClient: typeof loadCounterpartiesClient;
  readonly executeCounterpartyRead: typeof executeCounterpartyRead;
  readonly executeCounterpartyRoleHistory: typeof executeCounterpartyRoleHistory;
  readonly executeDuplicateCandidateDetail: typeof executeDuplicateCandidateDetail;
  readonly executeGuestPartyResolution: typeof executeGuestPartyResolution;
  readonly loadPartiesClient: typeof loadPartiesClient;
  readonly executePartyContactPointDetail: typeof executePartyContactPointDetail;
  readonly executePartyContactPoints: typeof executePartyContactPoints;
  readonly executePartyCorrection: typeof executePartyCorrection;
  readonly executePartyDetail: typeof executePartyDetail;
  readonly executePartyMatch: typeof executePartyMatch;
  readonly executePartyMatchDecision: typeof executePartyMatchDecision;
  readonly executePartyMergeReadiness: typeof executePartyMergeReadiness;
  readonly executePartyOfficialIdentifierDetail: typeof executePartyOfficialIdentifierDetail;
  readonly executePartyOfficialIdentifierHistory: typeof executePartyOfficialIdentifierHistory;
  readonly executePartyRelationshipDetail: typeof executePartyRelationshipDetail;
  readonly getPartyRegistryReadiness: typeof getPartyRegistryReadiness;
}

export type PartyRegistryClientError = HttpClientError.HttpClientError | Schema.SchemaError;

export type PartyRegistryClientEffect<Success> = Effect.Effect<Success, PartyRegistryClientError, never>;

export type PartyRegistryClientOptions = PartyRegistryHttpClientOptions;

export const getPartyRegistryReadiness = (
  options: PartyRegistryClientOptions = {},
): PartyRegistryClientEffect<PartyRegistryReadiness> =>
  createPartyRegistryHttpClient({
    ...options,
    operationContext: options.operationContext ?? partyRegistryOperationContexts.readiness,
  }).pipe(Effect.flatMap((client) => client.foundation.readiness({})));

export const partyRegistryClient = {
  executeAresLookup,
  executeCounterpartyRead,
  executeCounterpartyRoleHistory,
  executeDuplicateCandidateDetail,
  executeGuestPartyResolution,
  executePartyContactPointDetail,
  executePartyContactPoints,
  executePartyCorrection,
  executePartyDetail,
  executePartyMatch,
  executePartyMatchDecision,
  executePartyMergeReadiness,
  executePartyOfficialIdentifierDetail,
  executePartyOfficialIdentifierHistory,
  executePartyRelationshipDetail,
  getPartyRegistryReadiness,
  loadCounterpartiesClient,
  loadPartiesClient,
} satisfies PartyRegistryClient;

export { recoverPartyCreate, recoverPartyCreateWithAuthorization } from './party-command-client.ts';

export * from './legacy-ico-inventory-client.ts';

export * from './party-source-effect-receipt-client.ts';

export * from './counterparty-migration-correlation-client.ts';

export * from './source-person-admission-client.ts';

export * from './source-contact-points-client.ts';
export * from './source-profile-export-client.ts';

export * from './source-counterparty-admission-client.ts';

export * from './organization-ico-facts-client.ts';

export * from './counterparty-organization-ico-facts-client.ts';

export * from './organization-record-facts-client.ts';
export * from './organization-business-name-export-client.ts';
export * from './source-party-search-client.ts';
