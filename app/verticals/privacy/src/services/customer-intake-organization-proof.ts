import { ReadHandlerUnavailable, requireModuleOperation } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import {
  readVerifiedGatewayActor,
  readVerifiedGatewayRouteScope,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CustomerProfileOrganizationIcoFactsCurrentSchema } from '@app/commerce-customer-context/api/customer-profile-organization-ico-facts';
import type { CustomerProfileOrganizationIcoFactsRequest } from '@app/commerce-customer-context/api/customer-profile-organization-ico-facts';
import { CounterpartyPurchasingProfileRefSchema } from '@app/commerce-customer-context/resources/counterparty-purchasing-profile';
import {
  OrganizationRecordFactsRequestSchema,
  OrganizationRecordFactsResponseSchema,
} from '@app/party-registry/apis/organization-record-facts';
import type { OrganizationRecordFactsRequest } from '@app/party-registry/apis/organization-record-facts';
import { executeOrganizationRecordFactsWithAuthorization } from '@app/party-registry/apis/organization-record-facts/client';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Option, Redacted, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { readOrganizationProfileOwnerFacts } from './organization-business-applicability.service.ts';
import { privacyEvidenceCall } from '../declared-evidence-calls.ts';

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Current customer intake organization proof is unavailable',
    }),
    'cause',
    { value: Redacted.make(cause) },
  );

export const organizationProofDelegation = (
  request: CustomerProfileOrganizationIcoFactsRequest | OrganizationRecordFactsRequest,
  scope: OperationalScope,
) => {
  const profile = 'profileRef' in request;
  return {
    audience: profile ? 'commerce-customer-context' : 'party-registry',
    callingAppId: 'privacy',
    legalEntityScope: 'subject',
    requestCorrelation: scope.correlationId,
    subject: {
      _tag: 'NativeRouteRead',
      operationRequirementKey: profile
        ? 'privacy.core.requirement.customer-intake-organization-profile'
        : 'privacy.core.requirement.customer-intake-organization-party',
      requestHash: computeCanonicalValueHash(request),
      scope,
    },
  } as const;
};

const acquire = Effect.fn('Privacy.customerIntakeOrganizationAuthority')(function* acquire(
  request: CustomerProfileOrganizationIcoFactsRequest | OrganizationRecordFactsRequest,
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const delegation = organizationProofDelegation(request, scope);
  yield* requireModuleOperation(delegation.subject.operationRequirementKey);
  // Declared in-transaction evidence call (demo divergence, DEPLOYMENT.md); see ../declared-evidence-calls.ts.
  return yield* acquireDelegatedGatewayContext(delegation, crypto).pipe(privacyEvidenceCall.customerIntakeOwnerContext);
});

const profileParty = Effect.fn('Privacy.customerIntakeOrganizationProfileParty')(function* profileParty(
  resourceId: string,
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const profileRef = yield* Schema.decodeUnknownEffect(CounterpartyPurchasingProfileRefSchema)({
    moduleId: 'commerce.customer-context',
    resourceId,
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
    tenantId: scope.tenantId,
  });
  const request = { profileRef };
  const gateway = yield* acquire(request, scope, crypto);
  const result = yield* readOrganizationProfileOwnerFacts(request, gateway, scope);
  return Schema.is(CustomerProfileOrganizationIcoFactsCurrentSchema)(result) &&
    Schema.toEquivalence(CounterpartyPurchasingProfileRefSchema)(result.profileRef, profileRef) &&
    result.legalEntityRef.resourceId === scope.legalEntityId &&
    result.legalEntityRef.tenantId === scope.tenantId &&
    result.counterpartyRef.tenantId === scope.tenantId &&
    result.currentCustomerRoleRef.tenantId === scope.tenantId &&
    result.partyRef.tenantId === scope.tenantId
    ? Option.some(result.partyRef)
    : Option.none();
});

/** Existing native owner reads prove the current canonical organization and original source correlation. */
export const hasCurrentCustomerIntakeOrganizationProof = Effect.fn('Privacy.customerIntakeOrganizationProof')(
  function* currentOrganization(
    request: SourceProcessingEligibilityRequest,
    scope: OperationalScope,
    crypto: SecureRandom.SecureRandom['Service'],
  ) {
    const { source, target } = request;
    // The API principal owns the exact context; only the signed native receiver can continue the proof.
    const native = readVerifiedGatewayRouteScope(scope)?.nativeReadReceiver;
    if (
      source === null ||
      target === null ||
      request.organizationBusinessUse === undefined ||
      scope.authMethod !== 'system' ||
      readVerifiedGatewayActor(scope)?.appId !== 'symmy-integration' ||
      native?.originalWorkloadKey !== 'integration.symmy-admit' ||
      native.requestHash !== computeCanonicalValueHash(request)
    ) {
      return false;
    }
    const party = yield* (
      target.kind === 'PARTY'
        ? Schema.decodeUnknownEffect(PartyRefSchema)({
            moduleId: 'party.registry',
            resourceId: target.resourceId,
            resourceType: 'party.registry.party',
            tenantId: scope.tenantId,
          }).pipe(Effect.map(Option.some))
        : profileParty(target.resourceId, scope, crypto)
    ).pipe(Effect.mapError(unavailable));
    if (Option.isNone(party)) {
      return false;
    }
    const partyRequest = yield* Schema.decodeUnknownEffect(OrganizationRecordFactsRequestSchema)({
      partyRef: party.value,
      sourceRecord: {
        recordId: source.recordId,
        source: {
          issuer: source.issuer,
          namespace: source.namespace,
          recordType: source.recordType,
          routeRef: source.routeRef,
        },
      },
      target: 'PARTY',
    }).pipe(Effect.mapError(unavailable));
    const gateway = yield* acquire(partyRequest, scope, crypto).pipe(Effect.mapError(unavailable));
    const result = yield* executeOrganizationRecordFactsWithAuthorization(
      partyRequest,
      gateway.authorization,
      scope.correlationId,
      { baseUrl: gateway.apiBaseUrl, compositionRevision: gateway.compositionRevision },
    ).pipe(
      privacyEvidenceCall.organizationPartyRecordFacts,
      Effect.flatMap(Schema.decodeUnknownEffect(OrganizationRecordFactsResponseSchema)),
      Effect.mapError(unavailable),
    );
    return (
      result.outcome === 'CURRENT_ORGANIZATION' &&
      Schema.toEquivalence(PartyRefSchema)(result.partyRef, party.value) &&
      result.sourceCitation?.sourceDecisionRef.tenantId === scope.tenantId
    );
  },
);
