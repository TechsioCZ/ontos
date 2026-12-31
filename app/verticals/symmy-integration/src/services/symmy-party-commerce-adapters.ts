import { ImportBuyerVatStatusPayloadSchema } from '@app/tax/actions/import-buyer-vat-status';
import { executeImportBuyerVatStatusWithAuthorization } from '@app/tax/api/import-buyer-vat-status-action-client';
import { readSymmyGroupMembershipFacts } from '../../shared/readers/symmy-membership-customer-facts.ts';
import { SymmyGroupMembershipProfileSchema } from '../../shared/domain/symmy-customer-group-batch.ts';
import { ChangeOrganizationCustomerProfileIcoActionIneligibleProblemSchema } from '@app/commerce-customer-context/api/change-organization-customer-profile-ico-action';
import {
  ChangeOrganizationCustomerProfileIcoPayloadSchema,
  ChangeOrganizationCustomerProfileIcoResultSchema,
  OrganizationCustomerProfileIcoRequestSchema,
} from '@app/commerce-customer-context/domain/organization-profile-ico';
import { executeChangeOrganizationCustomerProfileIcoWithAuthorization } from '@app/commerce-customer-context/api/change-organization-customer-profile-ico-action/client';
import { executeOrganizationCustomerProfileIcoWithAuthorization } from '@app/commerce-customer-context/api/organization-customer-profile-ico/client';
import { normalizeOfficialIdentifier } from '@app/party-registry/domain/identifier-contracts';
import {
  OrganizationRecordFactsRequestSchema,
  OrganizationBusinessUpdateInputSchema,
  OrganizationSourceRecordSchema,
} from '@app/party-registry/apis/organization-record-facts';
import { executeOrganizationRecordFactsWithAuthorization } from '@app/party-registry/apis/organization-record-facts/client';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { CustomerGroupRefSchema } from '@app/commerce-customer-context/resources/customer-group';
import { OrganizationProfileSourceReceiptSchema } from '@app/commerce-customer-context/domain/organization-profile-source';
import { projectSymmyOrganizationAcceptedEffect } from '../../shared/domain/symmy-source-organization-projections.ts';
import { SymmySourceOrganizationWitnessSchema } from '@app/shared-contracts/symmy/organization-source-witness';
import { AddSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/add-saved-address-action';
import { UpdateSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/update-saved-address-action';
import { RemoveSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/remove-saved-address-action';
import { executeAddSavedAddressWithAuthorization } from '@app/commerce-customer-context/api/add-saved-address-action/client';
import { executeUpdateSavedAddressWithAuthorization } from '@app/commerce-customer-context/api/update-saved-address-action/client';
import { executeRemoveSavedAddressWithAuthorization } from '@app/commerce-customer-context/api/remove-saved-address-action/client';
import type { SavedAddressSourceReceiptResponse } from '@app/commerce-customer-context/api/saved-address-source-receipt';
import { SavedAddressSourceReceiptRequestSchema } from '@app/commerce-customer-context/api/saved-address-source-receipt';
import { executeSavedAddressSourceReceiptWithAuthorization } from '@app/commerce-customer-context/api/saved-address-source-receipt/client';
import { symmyOwnerOperationRequirementKey } from '../../shared/domain/symmy-owner-operation-requirements.ts';
import { RegisteredGatewayRecoverySchema } from '@app/core-runtime/auth/system-principal-context-provenance';
import { computeActionRequestHash, computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import {
  createPartyRequestIdentity,
  matchPartyRequestIdentity,
  updatePartyRequestIdentity,
  correctPartyFactRequestIdentity,
  counterpartyCustomerOnboardRequestIdentity,
  addContactPointRequestIdentity,
  updateContactPointRequestIdentity,
  endContactPointRequestIdentity,
} from '@app/party-registry/api/native-action-request-identity';
import {
  createCustomerGroupRequestIdentity,
  updateCustomerGroupRequestIdentity,
  ensureRetailCustomerProfileRequestIdentity,
  createCounterpartyPurchasingProfileRequestIdentity,
  applyCustomerGroupMembershipSourceRequestIdentity,
  changeCustomerProfileIcoRequestIdentity,
  changeOrganizationCustomerProfileIcoRequestIdentity,
  assignCustomerPriceGroupRequestIdentity,
  assignCounterpartyPriceGroupRequestIdentity,
  addSavedAddressRequestIdentity,
  updateSavedAddressRequestIdentity,
  removeSavedAddressRequestIdentity,
} from '@app/commerce-customer-context/domain/native-action-request-identity';
import type { CreatePartyResultSchema, MatchPartyResultSchema } from '@app/party-registry/api';
import {
  AddContactPointPayloadSchema,
  CounterpartyCustomerOnboardPayloadSchema,
  EndContactPointPayloadSchema,
  UpdateContactPointPayloadSchema,
  CorrectPartyFactPayloadSchema,
  CreatePartyPayloadSchema,
  MatchPartyPayloadSchema,
  PartyCommandUnprocessableProblemSchema,
  ResolvePartyCommandCommitPayloadSchema,
  UpdatePartyPayloadSchema,
} from '@app/party-registry/api';
import {
  addContactPointWithAuthorization,
  counterpartyCustomerOnboardWithAuthorization,
  endContactPointWithAuthorization,
  updateContactPointWithAuthorization,
  correctPartyFactWithAuthorization,
  createPartyWithAuthorization,
  matchPartyWithAuthorization,
  updatePartyWithAuthorization,
} from '@app/party-registry/api/client';
import { PartySourceEffectReceiptRequestSchema } from '@app/party-registry/apis/party-source-effect-receipt';
import { executePartySourceEffectReceiptWithAuthorization } from '@app/party-registry/apis/party-source-effect-receipt/client';
import { CustomerPriceGroupAssignmentReceiptRequestSchema } from '@app/commerce-customer-context/api/customer-price-group-assignment-receipt';
import type { CustomerPriceGroupAssignmentReceiptResponse } from '@app/commerce-customer-context/api/customer-price-group-assignment-receipt';
import { executeCustomerPriceGroupAssignmentReceiptWithAuthorization } from '@app/commerce-customer-context/api/customer-price-group-assignment-receipt/client';
import { AssignCustomerPriceGroupPayloadSchema } from '@app/commerce-customer-context/api/assign-customer-price-group-action';
import { AssignCounterpartyPriceGroupPayloadSchema } from '@app/commerce-customer-context/api/assign-counterparty-price-group-action';
import {
  ApplyCustomerGroupMembershipSourceActionIneligibleProblemSchema,
  ApplyCustomerGroupMembershipSourcePayloadSchema,
} from '@app/commerce-customer-context/api/apply-customer-group-membership-source-action';
import { ChangeCustomerProfileIcoPayloadSchema } from '@app/commerce-customer-context/api/change-customer-profile-ico-action';
import { CreateCounterpartyPurchasingProfilePayloadSchema } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profile-action';
import { CreateCustomerGroupPayloadSchema } from '@app/commerce-customer-context/api/create-customer-group-action';
import { EnsureRetailCustomerProfilePayloadSchema } from '@app/commerce-customer-context/api/ensure-retail-customer-profile-action';
import {
  UpdateCustomerGroupActionIneligibleProblemSchema,
  UpdateCustomerGroupPayloadSchema,
} from '@app/commerce-customer-context/api/update-customer-group-action';
import {
  executeApplyCustomerGroupMembershipSourceWithAuthorization,
  executeAssignCustomerPriceGroupWithAuthorization,
  executeAssignCounterpartyPriceGroupWithAuthorization,
  executeChangeCustomerProfileIcoWithAuthorization,
  executeCreateCounterpartyPurchasingProfileWithAuthorization,
  executeCreateCustomerGroupWithAuthorization,
  executeEnsureRetailCustomerProfileWithAuthorization,
  executeUpdateCustomerGroupWithAuthorization,
} from '@app/commerce-customer-context/api/client';
import { CustomerGroupDefinitionSourceRequestSchema } from '@app/commerce-customer-context/api/customer-group-definition-source';
import { executeCustomerGroupDefinitionSourceWithAuthorization } from '@app/commerce-customer-context/api/customer-group-definition-source/client';
import { CustomerGroupMembershipSourceReceiptRequestSchema } from '@app/commerce-customer-context/api/customer-group-membership-source-receipt';
import { executeCustomerGroupMembershipSourceReceiptWithAuthorization } from '@app/commerce-customer-context/api/customer-group-membership-source-receipt/client';
import { CustomerProfileSourceRequestSchema } from '@app/commerce-customer-context/api/customer-profile-source';
import type { CustomerProfileSourceResponse } from '@app/commerce-customer-context/api/customer-profile-source';
import { executeCustomerProfileSourceWithAuthorization } from '@app/commerce-customer-context/api/customer-profile-source/client';
import { CustomerProfileIcoRequestSchema } from '@app/commerce-customer-context/api/customer-profile-ico';
import type { CustomerProfileIcoResponseSchema } from '@app/commerce-customer-context/api/customer-profile-ico';
import type { CustomerGroupDefinitionSourceResponse } from '@app/commerce-customer-context/api/customer-group-definition-source';
import { executeCustomerProfileIcoWithAuthorization } from '@app/commerce-customer-context/api/customer-profile-ico/client';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { BULK_OWNER_ACTION_ITEM_LIMIT } from '@app/party-registry/domain/bulk-owner-action';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { SymmyCustomerDenialCodeSchema, SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { Config, Context, Effect, Layer, Match, Option, Predicate, Redacted, Result, Schema, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';

import {
  SymmyPartyCommerceIntentSchema,
  SymmyPartyCommerceOwnerReceiptSchema,
  resolveSymmyRetailProfileParty,
  resolveSymmyCounterpartyOnboardParty,
  resolveSymmyContactPointParty,
  resolveSymmyCounterpartyProfileCounterparty,
  resolveSymmyRetailSavedAddress,
  resolveSymmyRetailSavedAddressFromProfile,
  resolveSymmyCounterpartySavedAddress,
  resolveSymmyCounterpartySavedAddressFromProfile,
  resolveSymmyOrganizationProfileIco,
  symmyMembershipCustomerSource,
} from '../../shared/domain/symmy-party-commerce-intents.ts';
import type { SymmyPartyCommerceIntent } from '../../shared/domain/symmy-party-commerce-intents.ts';
import { SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import { symmyBulkOwnerOperationOf } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import type { SymmyBulkOwnerOperation } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import {
  symmyBulkOwnerCall,
  symmyBulkOwnerItems,
  symmyBulkOwnerRequestHash,
} from '../../shared/domain/symmy-bulk-owner-request.ts';
import { changedStatus, createdPartyStatus, sendSymmyBulkOwnerCall } from './symmy-bulk-owner-calls.ts';
import type { SymmyBulkOwnerItemAnswer, SymmyOwnerStatus } from './symmy-bulk-owner-calls.ts';
import type {
  SymmyBulkEffectAdapter,
  SymmyBulkOwnerAnswer,
  SymmyBulkOwnerCallInput,
  SymmyBulkOwnerReply,
  SymmyEffectAdapter,
  SymmyEffectAdapterInput,
} from './symmy-effect-adapters.service.ts';
import { symmyJobWorkerDelegationFailure, symmyJobWorkerUnavailable } from './symmy-job-worker-error.ts';
import type { SymmyJobWorkerError } from './symmy-job-worker-error.ts';
import { ownerRefused, SymmyOwnerAnswerSettles } from './symmy-owner-answer-settles.ts';
import { readOriginalOwnerAttempt } from './symmy-owner-request-recovery.ts';

/** Delegated calls present this module's own credential. */
const OWN_APP_ID = 'symmy-integration';

const DiagnosticFailureSchema = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z]\w{0,99}$/u))),
  status: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 400 }))),
});
const traceProfileStage = Effect.fn('SymmyPartyCommerceAdapters.traceProfileStage')(function* traceProfileStage(
  stage: string,
  detail: Option.Option<typeof DiagnosticFailureSchema.Type> = Option.none(),
) {
  const enabled = yield* Config.Boolean('ONTOS_C14_TRACE_PROBLEMS').pipe(
    Config.withDefault(false),
    Effect.orElseSucceed(() => false),
  );
  if (!enabled) {
    return yield* Effect.void;
  }
  if (Option.isSome(detail)) {
    return yield* Effect.logWarning({
      boundary: 'symmy-retail-profile',
      failureTag: detail.value._tag ?? 'unclassified',
      stage,
      status: detail.value.status ?? 0,
    });
  }
  return yield* Effect.logWarning({ boundary: 'symmy-retail-profile', stage });
});

const createPartyActionKey = 'party.registry.create-party';
const tax = 'commerce.tax';
const buyerVatOperation = {
  declaration: 'commerce.tax.buyer-vat-status.import',
  entrypointKey: 'commerce.tax.import-buyer-vat-status',
  moduleId: tax,
  tag: 'ImportBuyerVatStatus',
} as const;
const party = 'party.registry';
const commerce = 'commerce.customer-context';
const customerProfileSourceDeclaration = 'commerce.customer-context.customer-profile-source.read';
const customerProfileSourceRead = 'commerce.customer-context.api.customer-profile-source';
const operations = [
  {
    declaration: 'party.registry.party.create',
    entrypointKey: createPartyActionKey,
    moduleId: party,
    tag: 'PartyCreate',
  },
  {
    declaration: 'party.registry.party-match.record',
    entrypointKey: 'party.registry.match-party',
    moduleId: party,
    tag: 'PartyMatch',
  },
  {
    declaration: 'party.registry.party.update',
    entrypointKey: 'party.registry.update-party',
    moduleId: party,
    tag: 'PartyUpdate',
  },
  {
    declaration: 'party.registry.party-fact.correct',
    entrypointKey: 'party.registry.correct-party-fact',
    moduleId: party,
    tag: 'PartyCorrect',
  },
  {
    declaration: 'commerce.customer-context.customer-group.create',
    entrypointKey: 'commerce.customer-context.create-customer-group',
    moduleId: commerce,
    tag: 'CustomerGroupCreate',
  },
  {
    declaration: 'commerce.customer-context.customer-group.update',
    entrypointKey: 'commerce.customer-context.update-customer-group',
    moduleId: commerce,
    tag: 'CustomerGroupUpdate',
  },
  {
    declaration: 'commerce.customer-context.customer-group-membership-source.apply',
    entrypointKey: 'commerce.customer-context.apply-customer-group-membership-source',
    moduleId: commerce,
    tag: 'CustomerGroupMembership',
  },
  {
    declaration: 'commerce.customer-context.customer-profile-ico.change',
    entrypointKey: 'commerce.customer-context.change-customer-profile-ico',
    moduleId: commerce,
    tag: 'CustomerProfileIco',
  },
  {
    declaration: 'commerce.customer-context.retail-customer-profile.ensure',
    entrypointKey: 'commerce.customer-context.ensure-retail-customer-profile',
    moduleId: commerce,
    tag: 'EnsureRetailProfile',
  },
  {
    declaration: 'commerce.customer-context.counterparty-purchasing-profile.create',
    entrypointKey: 'commerce.customer-context.create-counterparty-purchasing-profile',
    moduleId: commerce,
    tag: 'CreateCounterpartyProfile',
  },
  {
    declaration: 'commerce.customer-context.customer-price-group.assign',
    entrypointKey: 'commerce.customer-context.assign-customer-price-group',
    moduleId: commerce,
    tag: 'AssignCustomerPriceGroup',
  },
  {
    declaration: 'commerce.customer-context.counterparty-price-group.assign',
    entrypointKey: 'commerce.customer-context.assign-counterparty-price-group',
    moduleId: commerce,
    tag: 'AssignCounterpartyPriceGroup',
  },

  {
    declaration: 'party.registry.counterparty.onboard',
    entrypointKey: 'party.registry.counterparty-customer-onboard',
    moduleId: party,
    tag: 'OnboardCounterpartyCustomer',
  },
  {
    declaration: 'party.registry.contact-point.add',
    entrypointKey: 'party.registry.add-contact-point',
    moduleId: party,
    tag: 'AddPartyContactPoint',
  },
  {
    declaration: 'party.registry.contact-point.update',
    entrypointKey: 'party.registry.update-contact-point',
    moduleId: party,
    tag: 'UpdatePartyContactPoint',
  },
  {
    declaration: 'party.registry.contact-point.end',
    entrypointKey: 'party.registry.end-contact-point',
    moduleId: party,
    tag: 'EndPartyContactPoint',
  },
  {
    declaration: 'commerce.customer-context.saved-address.add',
    entrypointKey: 'commerce.customer-context.add-saved-address',
    moduleId: commerce,
    tag: 'AddSavedAddress',
  },
  {
    declaration: 'commerce.customer-context.saved-address.update',
    entrypointKey: 'commerce.customer-context.update-saved-address',
    moduleId: commerce,
    tag: 'UpdateSavedAddress',
  },
  {
    declaration: 'commerce.customer-context.saved-address.remove',
    entrypointKey: 'commerce.customer-context.remove-saved-address',
    moduleId: commerce,
    tag: 'RemoveSavedAddress',
  },
  {
    declaration: 'commerce.customer-context.organization-customer-profile-ico.change',
    entrypointKey: 'commerce.customer-context.change-organization-customer-profile-ico',
    moduleId: commerce,
    tag: 'OrganizationCustomerProfileIco',
  },
  buyerVatOperation,
] as const;

type Operation = (typeof operations)[number];
type IntentScope = Pick<SymmyEffectAdapterInput, 'effect' | 'legalEntityId'>;
type Status = SymmyOwnerStatus;
const denialCode = (owner: string, code: string | undefined) => {
  if (Schema.is(SymmyCustomerDenialCodeSchema)(code)) {
    return code;
  }
  if (owner === tax) {
    return 'vat_declaration_rejected';
  }
  return owner === party ? 'party_command_denied' : 'customer_context_denied';
};
const outcome = (input: Pick<SymmyEffectAdapterInput, 'effect'>, status: Status, code?: string) => {
  const owner = input.effect.ref.operation.moduleId;
  const result = { effectId: input.effect.ref.effectId, owner, status };
  return Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)(
    status === 'denied' ? { ...result, reasonCode: denialCode(owner, code) } : result,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
};

const sourceMatches = (
  input: IntentScope,
  source: {
    readonly issuer: string;
    readonly namespace: string;
    readonly recordType: string;
    readonly routeRef: string;
  },
  recordId: string,
  occurrenceId: string,
) => {
  const original = input.effect.ref.occurrence;
  return (
    source.issuer === original.record.issuerId &&
    source.namespace === original.record.sourceNamespace &&
    source.recordType === original.record.entityKind &&
    source.routeRef === original.record.route.integrationRouteId &&
    recordId === original.record.sourceRecordId &&
    occurrenceId === original.occurrenceId
  );
};

const partyEvidenceMatches = (
  input: IntentScope,
  evidence:
    | readonly {
        readonly kind: string;
        readonly occurrenceId?: string;
        readonly recordId?: string;
        readonly source?: {
          readonly issuer: string;
          readonly namespace: string;
          readonly recordType: string;
          readonly routeRef: string;
        };
      }[]
    | undefined,
) =>
  evidence !== undefined &&
  evidence.length > 0 &&
  evidence.every(
    (item) =>
      item.kind === 'CLIENT_SOURCE_ASSERTION' &&
      item.source !== undefined &&
      item.recordId !== undefined &&
      item.occurrenceId !== undefined &&
      sourceMatches(input, item.source, item.recordId, item.occurrenceId),
  );

const targetMatches = (input: IntentScope, target: { readonly resourceId: string; readonly tenantId: string }) =>
  input.effect.ref.originalTarget !== undefined &&
  input.effect.ref.originalTarget.resourceId === target.resourceId &&
  input.effect.ref.originalTarget.tenantId === target.tenantId &&
  target.tenantId === input.effect.ref.occurrence.record.route.tenantId;

const groupSourceMatches = (
  input: IntentScope,
  source: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CustomerGroupCreate' }>['payload']['source'],
) => {
  const original = input.effect.ref;
  return (
    source !== undefined &&
    source.effectId === original.effectId &&
    source.issuer === original.occurrence.record.issuerId &&
    source.namespace === original.occurrence.record.sourceNamespace &&
    source.recordId === original.occurrence.record.sourceRecordId &&
    source.route.id === original.occurrence.record.route.integrationRouteId &&
    source.route.revision === original.routeRevision &&
    source.mappingRevision === original.mappingVersion
  );
};
const membershipSourceMatches = (
  input: IntentScope,
  payload: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CustomerGroupMembership' }>['payload'],
) => {
  const original = input.effect.ref;
  return (
    payload.source.effectId === original.effectId &&
    payload.source.sourceRecordId === original.occurrence.record.sourceRecordId &&
    payload.source.assertionId === original.occurrence.occurrenceId &&
    payload.manager.tenantId === original.occurrence.record.route.tenantId &&
    payload.manager.issuer === original.occurrence.record.issuerId &&
    payload.manager.sourceNamespace === original.occurrence.record.sourceNamespace &&
    payload.route.id === original.occurrence.record.route.integrationRouteId &&
    payload.route.revision === original.routeRevision
  );
};
const profileSourceMatches = (
  input: IntentScope,
  source: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'EnsureRetailProfile' }>['payload']['source'],
) =>
  source !== undefined &&
  source.effectId === input.effect.ref.effectId &&
  source.mappingRevision === input.effect.ref.mappingVersion &&
  source.route.revision === input.effect.ref.routeRevision &&
  sourceMatches(
    input,
    {
      issuer: source.issuer,
      namespace: source.namespace,
      recordType: source.recordType,
      routeRef: source.route.id,
    },
    source.recordId,
    source.occurrenceId,
  );

const lifecycleSourceMatches = (
  input: IntentScope,
  sourceReference: Extract<
    SymmyPartyCommerceIntent,
    { readonly _tag: 'AddPartyContactPoint' }
  >['payload']['sourceReference'],
) =>
  sourceReference !== undefined &&
  sourceMatches(input, sourceReference.source, sourceReference.recordId, sourceReference.occurrenceId);
const partyCreationTargetMatches = (
  input: IntentScope,
  partyRef: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddPartyContactPoint' }>['payload']['partyRef'],
) =>
  partyRef.tenantId === input.effect.ref.occurrence.record.route.tenantId &&
  (input.effect.ref.originalTarget === undefined || targetMatches(input, partyRef));

const addressSourceMatches = (
  input: IntentScope,
  source: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddSavedAddress' }>['payload']['source'],
) => {
  if (source === undefined || source.identity === null) {
    return false;
  }
  return (
    sourceMatches(input, source.identity, source.identity.recordId, source.identity.occurrenceId) &&
    source.effectId === input.effect.ref.effectId &&
    source.mappingRevision === input.effect.ref.mappingVersion &&
    source.routeRevision === input.effect.ref.routeRevision
  );
};

/** Only an organization states its company IČO to Party, beside its DIČ; a person's IČO is never imported. */
const companyIcoOnly = (candidate: {
  readonly officialIdentifiers: readonly { readonly identifierType: string }[];
  readonly partyType: string;
}) =>
  candidate.partyType === 'ORGANIZATION' ||
  candidate.officialIdentifiers.every((identifier) => identifier.identifierType !== 'ICO');

/** Reject mismatched evidence before acquiring any owner credential or invoking a business Action. */
export const symmyPartyCommerceIntentMatchesEffect = (input: IntentScope, intent: SymmyPartyCommerceIntent): boolean =>
  Match.value(intent).pipe(
    Match.tags({
      AddPartyContactPoint: ({ payload }) =>
        lifecycleSourceMatches(input, payload.sourceReference) && partyCreationTargetMatches(input, payload.partyRef),
      AddPartyContactPointFromParty: () => false,
      AddSavedAddress: ({ payload }) =>
        input.effect.ref.originalTarget === undefined &&
        addressSourceMatches(input, payload.source) &&
        payload.profile.profileRef.tenantId === input.effect.ref.occurrence.record.route.tenantId,
      AddSavedCounterpartyAddressFromOwnerReceipts: () => false,
      AddSavedCounterpartyAddressFromProfileEffect: () => false,
      AddSavedRetailAddressFromOwnerReceipts: () => false,
      AddSavedRetailAddressFromProfileEffect: () => false,
      AssignCounterpartyPriceGroup: ({ authorizationSubject, payload }) =>
        targetMatches(input, payload.profile) &&
        profileSourceMatches(input, payload.source) &&
        payload.priceGroupRef.tenantId === input.effect.ref.occurrence.record.route.tenantId &&
        authorizationSubject.kind === 'COUNTERPARTY' &&
        authorizationSubject.counterpartyRef.resourceId === payload.counterpartyRef.resourceId &&
        authorizationSubject.counterpartyRef.tenantId === payload.profile.tenantId,
      AssignCustomerPriceGroup: ({ authorizationSubject, payload }) =>
        targetMatches(input, payload.profile) &&
        profileSourceMatches(input, payload.source) &&
        payload.priceGroupRef.tenantId === input.effect.ref.occurrence.record.route.tenantId &&
        authorizationSubject.kind === 'RETAIL',
      CreateCounterpartyProfile: ({ payload }) =>
        input.effect.ref.originalTarget === undefined &&
        profileSourceMatches(input, payload.source) &&
        payload.trigger === 'AUTHORIZED_ONBOARDING' &&
        payload.subject.counterpartyRef.tenantId === input.effect.ref.occurrence.record.route.tenantId &&
        payload.subject.sellingLegalEntityRef?.resourceId === input.legalEntityId,
      CreateCounterpartyProfileFromCounterparty: () => false,
      CustomerGroupCreate: ({ payload }) =>
        input.effect.ref.originalTarget === undefined && groupSourceMatches(input, payload.source),
      CustomerGroupMembership: ({ payload }) =>
        targetMatches(input, payload.profile.profileRef) && membershipSourceMatches(input, payload),
      CustomerGroupUpdate: ({ payload }) =>
        targetMatches(input, payload.groupRef) && groupSourceMatches(input, payload.source),
      CustomerProfileIco: ({ payload }) =>
        payload.provenance.sourceContext !== null &&
        payload.effectId === input.effect.ref.effectId &&
        sourceMatches(
          input,
          payload.provenance.sourceContext,
          payload.provenance.sourceContext.recordId,
          payload.provenance.sourceContext.occurrenceId,
        ) &&
        targetMatches(input, payload.profileRef),
      EndPartyContactPoint: ({ payload }) =>
        lifecycleSourceMatches(input, payload.sourceReference) && targetMatches(input, payload.contactPointRef),
      EnsureRetailProfile: ({ payload }) =>
        input.effect.ref.originalTarget === undefined &&
        profileSourceMatches(input, payload.source) &&
        payload.trigger === 'AUTHORIZED_ONBOARDING' &&
        payload.subject.partyRef.tenantId === input.effect.ref.occurrence.record.route.tenantId &&
        payload.subject.sellingLegalEntityRef.resourceId === input.legalEntityId,
      EnsureRetailProfileFromParty: () => false,
      ImportBuyerVatStatus: ({ payload }) => {
        const { record } = input.effect.ref.occurrence;
        return (
          input.legalEntityId !== undefined &&
          payload.sourceEffectId === input.effect.ref.effectId &&
          record.entityKind === 'CUSTOMER' &&
          record.issuerId === payload.issuerId &&
          record.sourceNamespace === payload.sourceNamespace &&
          record.sourceRecordId === payload.sourceRecordId &&
          record.route.integrationRouteId === payload.routeId
        );
      },
      ImportBuyerVatStatusFromCounterparty: () => false,
      OnboardCounterpartyCustomer: ({ payload }) =>
        lifecycleSourceMatches(input, payload.sourceReference) &&
        partyCreationTargetMatches(input, payload.partyRef) &&
        input.legalEntityId !== undefined,
      OnboardCounterpartyCustomerFromParty: () => false,
      OrganizationCustomerProfileIco: ({ payload, sourceReference }) =>
        payload.effectId === input.effect.ref.effectId &&
        targetMatches(input, payload.profileRef) &&
        input.effect.ref.originalTarget?.moduleId === payload.profileRef.moduleId &&
        input.effect.ref.originalTarget.resourceType === payload.profileRef.resourceType &&
        sourceMatches(input, sourceReference.source, sourceReference.recordId, sourceReference.occurrenceId),
      OrganizationCustomerProfileIcoFromProfileEffect: () => false,
      PartyCorrect: ({ payload }) =>
        Match.value(payload).pipe(
          Match.when({ factKind: 'RELATIONSHIP' }, () => false),
          Match.orElse(
            (command) =>
              command.factKind !== 'OFFICIAL_IDENTIFIER' &&
              input.effect.ref.originalTarget?.resourceId === command.partyId &&
              partyEvidenceMatches(input, command.subjectEvidence),
          ),
        ),
      PartyCreate: ({ payload }) =>
        input.effect.ref.originalTarget === undefined &&
        companyIcoOnly(payload.candidate) &&
        partyEvidenceMatches(input, payload.candidate.subjectEvidence),
      PartyMatch: ({ payload }) =>
        input.effect.ref.originalTarget === undefined &&
        companyIcoOnly(payload.candidate) &&
        partyEvidenceMatches(input, payload.candidate.subjectEvidence),
      PartyUpdate: ({ payload }) =>
        targetMatches(input, payload.partyRef) && partyEvidenceMatches(input, payload.subjectEvidence),
      RemoveSavedAddress: ({ payload }) =>
        targetMatches(input, payload.savedAddressRef) && addressSourceMatches(input, payload.source),
      UpdateOrganizationNameFromParty: () => false,
      UpdatePartyContactPoint: ({ payload }) =>
        lifecycleSourceMatches(input, payload.sourceReference) && targetMatches(input, payload.contactPointRef),
      UpdateSavedAddress: ({ payload }) =>
        targetMatches(input, payload.savedAddressRef) && addressSourceMatches(input, payload.source),
    }),
    Match.exhaustive,
  );

const invocationErrorSchema = Schema.Struct({
  invocationId: ResolvePartyCommandCommitPayloadSchema.members[0].fields.invocationId,
});
const vatSourceDenied = Schema.is(
  Schema.Struct({
    code: Schema.Literal('tax_buyer_vat_import_access_denied'),
    reasons: Schema.Tuple([Schema.Literal('SOURCE_NOT_AUTHORITATIVE')]),
    status: Schema.Literal(403),
  }),
);
const ownerFailureSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
});
const ownerFailure = Effect.fn('SymmyPartyCommerceAdapters.ownerFailure')(function* ownerFailure(
  input: SymmyEffectAdapterInput,
  cause: unknown,
) {
  if (Schema.is(SymmyOwnerAnswerSettles)(cause)) {
    return yield* outcome(input, cause.status);
  }
  if (
    Schema.is(UpdateCustomerGroupActionIneligibleProblemSchema)(cause) &&
    cause.code === 'customer_group_definition_change_requires_new_group'
  ) {
    return yield* outcome(input, 'conflict');
  }
  if (Schema.is(ChangeOrganizationCustomerProfileIcoActionIneligibleProblemSchema)(cause)) {
    if (Schema.is(Schema.Literals(['MIGRATION_REQUIRED', 'AUTHORITY_NOT_FENCED']))(cause.code)) {
      return yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)({
        owner: commerce,
        reason: 'missing_context',
        status: 'unsupported',
      }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    }
    return yield* outcome(input, cause.code === 'INVALID_TRANSITION' ? 'conflict' : 'denied');
  }
  if (
    Schema.is(ApplyCustomerGroupMembershipSourceActionIneligibleProblemSchema)(cause) &&
    cause.code === 'TARGET_INELIGIBLE'
  ) {
    return yield* outcome(input, 'denied');
  }
  const invocation = Schema.decodeUnknownOption(invocationErrorSchema)(cause);
  if (Option.isSome(invocation)) {
    yield* input.recordInvocationId(invocation.value.invocationId);
    return yield* symmyJobWorkerUnavailable(cause);
  }
  if (Schema.is(PartyCommandUnprocessableProblemSchema)(cause)) {
    return yield* outcome(input, 'denied', cause.code);
  }
  const failure = Schema.decodeUnknownOption(ownerFailureSchema)(cause);
  if (Option.isSome(failure)) {
    const { code, status } = failure.value;
    if (status === 401 || status === 403) {
      return yield* outcome(input, 'denied', vatSourceDenied(cause) ? 'vat_source_not_authoritative' : code);
    }
    if (status === 404) {
      return yield* outcome(input, 'unresolved');
    }
    if (code === 'SOURCE_STALE' || code === 'customer_group_source_stale') {
      return yield* outcome(input, 'stale');
    }
    if (status === 409) {
      return yield* outcome(input, 'conflict');
    }
  }
  if (ownerRefused(cause)) {
    return yield* outcome(input, 'denied');
  }
  return yield* symmyJobWorkerUnavailable(cause);
});

export const SymmyPartyCommerceRequestScopeSchema = Schema.Struct({
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
});
export type SymmyPartyCommerceRequestScope = typeof SymmyPartyCommerceRequestScopeSchema.Encoded;
const nativeIdentityForIntent = (intent: SymmyPartyCommerceIntent) =>
  Match.value(intent).pipe(
    Match.tags({
      AddPartyContactPoint: (selected) => addContactPointRequestIdentity(selected.payload),
      AddPartyContactPointFromParty: () => Effect.fail(symmyJobWorkerUnavailable()),
      AddSavedAddress: (selected) => addSavedAddressRequestIdentity(selected.payload),
      AddSavedCounterpartyAddressFromOwnerReceipts: () => Effect.fail(symmyJobWorkerUnavailable()),
      AddSavedCounterpartyAddressFromProfileEffect: () => Effect.fail(symmyJobWorkerUnavailable()),
      AddSavedRetailAddressFromOwnerReceipts: () => Effect.fail(symmyJobWorkerUnavailable()),
      AddSavedRetailAddressFromProfileEffect: () => Effect.fail(symmyJobWorkerUnavailable()),
      AssignCounterpartyPriceGroup: (selected) => assignCounterpartyPriceGroupRequestIdentity(selected.payload),
      AssignCustomerPriceGroup: (selected) => assignCustomerPriceGroupRequestIdentity(selected.payload),
      CreateCounterpartyProfile: (selected) => createCounterpartyPurchasingProfileRequestIdentity(selected.payload),
      CreateCounterpartyProfileFromCounterparty: () => Effect.fail(symmyJobWorkerUnavailable()),
      CustomerGroupCreate: (selected) => createCustomerGroupRequestIdentity(selected.payload),
      CustomerGroupMembership: (selected) => applyCustomerGroupMembershipSourceRequestIdentity(selected.payload),
      CustomerGroupUpdate: (selected) => updateCustomerGroupRequestIdentity(selected.payload),
      CustomerProfileIco: (selected) => changeCustomerProfileIcoRequestIdentity(selected.payload),
      EndPartyContactPoint: (selected) => endContactPointRequestIdentity(selected.payload),
      EnsureRetailProfile: (selected) => ensureRetailCustomerProfileRequestIdentity(selected.payload),
      EnsureRetailProfileFromParty: () => Effect.fail(symmyJobWorkerUnavailable()),
      ImportBuyerVatStatus: ({ payload }) =>
        Effect.succeed({
          actionKey: buyerVatOperation.entrypointKey,
          normalizedPayload: payload,
          owningModuleKey: tax,
          schemaVersion: '1',
          target: {},
        }),
      ImportBuyerVatStatusFromCounterparty: () => Effect.fail(symmyJobWorkerUnavailable()),
      OnboardCounterpartyCustomer: (selected) => counterpartyCustomerOnboardRequestIdentity(selected.payload),
      OnboardCounterpartyCustomerFromParty: () => Effect.fail(symmyJobWorkerUnavailable()),
      OrganizationCustomerProfileIco: (selected) =>
        changeOrganizationCustomerProfileIcoRequestIdentity(selected.payload),
      OrganizationCustomerProfileIcoFromProfileEffect: () => Effect.fail(symmyJobWorkerUnavailable()),
      PartyCorrect: (selected) => correctPartyFactRequestIdentity(selected.payload),
      PartyCreate: (selected) => createPartyRequestIdentity(selected.payload),
      PartyMatch: (selected) => matchPartyRequestIdentity(selected.payload),
      PartyUpdate: (selected) => updatePartyRequestIdentity(selected.payload),
      RemoveSavedAddress: (selected) => removeSavedAddressRequestIdentity(selected.payload),
      UpdateOrganizationNameFromParty: () => Effect.fail(symmyJobWorkerUnavailable()),
      UpdatePartyContactPoint: (selected) => updateContactPointRequestIdentity(selected.payload),
      UpdateSavedAddress: (selected) => updateSavedAddressRequestIdentity(selected.payload),
    }),
    Match.exhaustive,
  );

/** Uses the provider's actual native normalization/target and Core's canonical hash; no authority is created. */
export const prepareSymmyPartyCommerceRequestHash = Effect.fn('SymmyPartyCommerceAdapters.prepareNativeHash')(
  function* prepareSymmyPartyCommerceRequestHash(
    intent: SymmyPartyCommerceIntent,
    scope: SymmyPartyCommerceRequestScope,
  ) {
    const identity = yield* nativeIdentityForIntent(intent).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    const principal = yield* Schema.decodeUnknownEffect(SymmyPartyCommerceRequestScopeSchema)(scope).pipe(
      Effect.mapError(symmyJobWorkerUnavailable),
    );
    return yield* Effect.try({
      catch: symmyJobWorkerUnavailable,
      try: () => computeActionRequestHash({ ...identity, principal }),
    });
  },
);

interface RegisteredSubjectContext {
  declarationKey: string;
  expectedPrincipalId?: string;
  legalEntityId?: string;
  operationRequirementKey: string;
}
const originalOwnerRequestMatches = (
  input: SymmyEffectAdapterInput,
  candidate: { readonly authContextRef: string; readonly principalId: string },
  requestHash: string,
) =>
  (input.originalExecutorPrincipalId === undefined || input.originalExecutorPrincipalId === candidate.principalId) &&
  (input.originalAuthContextRef === undefined || input.originalAuthContextRef === candidate.authContextRef) &&
  (input.originalRequestHash === undefined || input.originalRequestHash === requestHash);

/** Where an owner call comes from: the delivery of a job, or a synchronous admission. */
type OwnerCaller =
  | Pick<
      Extract<SymmyEffectAdapterInput, { readonly context: OutboxWorkerHandlerContext }>,
      'admission' | 'context' | 'legalEntityId'
    >
  | Pick<Extract<SymmyEffectAdapterInput, { readonly admission: object }>, 'admission' | 'context' | 'legalEntityId'>;
const ownerAudience = (moduleId: string) => {
  if (moduleId === tax) {
    return 'tax';
  }
  return moduleId === party ? 'party-registry' : 'commerce-customer-context';
};

/** The delegated credential of one owner call, for the operation its declaration and requirement name. */
const delegatedOwnerContext = Effect.fn('SymmyPartyCommerceAdapters.delegatedContext')(function* delegatedOwnerContext(
  crypto: SecureRandom.SecureRandom['Service'],
  input: OwnerCaller,
  operation: { readonly declarationKey: string; readonly entrypointKey: string; readonly moduleId: string },
  expectedPrincipalId?: string,
) {
  const { legalEntityId } = input;
  if (operation.moduleId === commerce && legalEntityId === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  const requestCorrelation = yield* crypto.uuidV4();
  const common: RegisteredSubjectContext = {
    declarationKey: operation.declarationKey,
    operationRequirementKey: symmyOwnerOperationRequirementKey(
      input.context === undefined ? 'admission' : 'worker',
      operation.entrypointKey,
    ),
  };
  if (legalEntityId !== undefined) {
    common.legalEntityId = legalEntityId;
  }
  if (expectedPrincipalId !== undefined) {
    common.expectedPrincipalId = expectedPrincipalId;
  }
  const subject =
    input.context === undefined
      ? { ...input.admission, ...common, _tag: 'RegisteredAdmission' as const }
      : { ...common, _tag: 'RegisteredWorkload' as const, context: input.context };
  const granted = yield* acquireDelegatedGatewayContext(
    {
      audience: ownerAudience(operation.moduleId),
      callingAppId: OWN_APP_ID,
      legalEntityScope: legalEntityId === undefined ? 'tenant' : 'subject',
      requestCorrelation,
      subject,
    },
    crypto,
  ).pipe(Effect.catch(symmyJobWorkerDelegationFailure));
  const { machineContext } = granted;
  if (machineContext === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  return { granted, machineContext, requestCorrelation };
});
const freshOwnerContext = Effect.fn('SymmyPartyCommerceAdapters.freshContext')(function* freshOwnerContext(
  crypto: SecureRandom.SecureRandom['Service'],
  input: SymmyEffectAdapterInput,
  declarationKey: string,
  moduleId: string,
  write: boolean,
  intent?: SymmyPartyCommerceIntent,
  providerEntrypointKey?: string,
) {
  if (
    moduleId === tax &&
    (input.context === undefined || input.legalEntityId === undefined || input.routeKey !== 'customersBatch')
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  const { granted, machineContext, requestCorrelation } = yield* delegatedOwnerContext(
    crypto,
    input,
    {
      declarationKey,
      entrypointKey: providerEntrypointKey ?? input.effect.ref.operation.entrypointKey,
      moduleId,
    },
    write ? input.originalExecutorPrincipalId : undefined,
  );
  let requestHash: string | undefined;
  if (write) {
    if (intent === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    const factualScope: SymmyPartyCommerceRequestScope = {
      principalId: machineContext.principalId,
      tenantId: input.effect.ref.occurrence.record.route.tenantId,
    };
    const scope =
      input.legalEntityId === undefined ? factualScope : { ...factualScope, legalEntityId: input.legalEntityId };
    requestHash = yield* prepareSymmyPartyCommerceRequestHash(intent, scope);
    if (!originalOwnerRequestMatches(input, machineContext, requestHash)) {
      return yield* symmyJobWorkerUnavailable();
    }
    yield* input.recordOwnerRequest({
      authContextRef: machineContext.authContextRef,
      executorPrincipalId: machineContext.principalId,
      requestHash,
    });
  }
  return {
    authContextRef: machineContext.authContextRef,
    authorization: granted.authorization,
    executorPrincipalId: machineContext.principalId,
    options: {
      baseUrl: granted.apiBaseUrl,
      compositionRevision: granted.compositionRevision,
      idempotencyKey: input.effect.ref.effectId,
    },
    partyOptions: {
      baseUrl: granted.apiBaseUrl,
      compositionRevision: granted.compositionRevision,
      correlationId: requestCorrelation,
      idempotencyKey: input.effect.ref.effectId,
    },
    requestCorrelation,
    requestHash,
  };
});

const readRequestHash = Effect.fn('SymmyPartyCommerceAdapters.readRequestHash')(function* readRequestHash<
  Decoded,
  Encoded,
>(schema: Schema.Codec<Decoded, Encoded>, request: Decoded) {
  const decoded = yield* Schema.decodeUnknownEffect(Schema.toType(schema))(request).pipe(
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  return yield* Effect.try({ catch: symmyJobWorkerUnavailable, try: () => computeCanonicalValueHash(decoded) });
});
/** The pinned request whose succeeded Core invocation this attempt already read and recorded in the ledger. */
type CommittedOwnerInput = SymmyEffectAdapterInput & { readonly committedInvocationId: string };
const freshRecoveryContext = Effect.fn('SymmyPartyCommerceAdapters.recoveryContext')(function* freshRecoveryContext(
  crypto: SecureRandom.SecureRandom['Service'],
  input: CommittedOwnerInput,
  declarationKey: string,
  moduleId: string,
  providerEntrypointKey: string,
  requestHash: string,
) {
  if (
    input.originalExecutorPrincipalId === undefined ||
    input.originalRequestHash === undefined ||
    input.originalAuthContextRef === undefined
  ) {
    yield* traceProfileStage('recovery-missing-original-identity');
    return Option.none();
  }
  type RecoverySubject = Extract<GatewayDelegationSubject, { readonly _tag: 'RegisteredRecovery' }>;
  let source: RecoverySubject['source'] =
    input.context === undefined
      ? { ...input.admission, _tag: 'Admission' }
      : { _tag: 'Worker', context: input.context };
  if (input.legalEntityId !== undefined) {
    source = { ...source, legalEntityId: input.legalEntityId };
  }
  const requestCorrelation = yield* crypto.uuidV4();
  const context = yield* acquireDelegatedGatewayContext(
    {
      audience: moduleId === party ? 'party-registry' : 'commerce-customer-context',
      callingAppId: OWN_APP_ID,
      legalEntityScope: input.legalEntityId === undefined ? 'tenant' : 'subject',
      requestCorrelation,
      subject: {
        _tag: 'RegisteredRecovery',
        declarationKey,
        operationRequirementKey: symmyOwnerOperationRequirementKey(
          input.context === undefined ? 'admission' : 'worker',
          providerEntrypointKey,
        ),
        originalActionKey: input.effect.ref.operation.entrypointKey,
        originalIdempotencyKey: input.effect.ref.effectId,
        originalPrincipalId: input.originalExecutorPrincipalId,
        originalRequestHash: input.originalRequestHash,
        requestHash,
        source,
      },
    },
    crypto,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  const { recovery } = context;
  if (recovery === undefined) {
    yield* traceProfileStage('recovery-response-missing');
    return Option.none();
  }
  const expected = yield* Schema.decodeUnknownEffect(RegisteredGatewayRecoverySchema)({
    originalActionInvocationId: input.committedInvocationId,
    originalActionKey: input.effect.ref.operation.entrypointKey,
    originalAuthContextRef: input.originalAuthContextRef,
    originalIdempotencyKey: input.effect.ref.effectId,
    originalPrincipalId: input.originalExecutorPrincipalId,
    originalRequestHash: input.originalRequestHash,
    requestHash,
  }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  if (!Schema.toEquivalence(RegisteredGatewayRecoverySchema)(expected, recovery)) {
    yield* traceProfileStage('recovery-response-metadata-mismatch');
    return Option.none();
  }
  return Option.some({
    authorization: context.authorization,
    options: { baseUrl: context.apiBaseUrl, compositionRevision: context.compositionRevision },
    originalActionInvocationId: input.committedInvocationId,
    requestCorrelation,
  });
});

const operationForIntent = (intent: SymmyPartyCommerceIntent) =>
  Match.value(intent).pipe(
    Match.tags({
      AddPartyContactPoint: () => operations[13],
      AddPartyContactPointFromParty: () => operations[13],
      AddSavedAddress: () => operations[16],
      AddSavedCounterpartyAddressFromOwnerReceipts: () => operations[16],
      AddSavedCounterpartyAddressFromProfileEffect: () => operations[16],
      AddSavedRetailAddressFromOwnerReceipts: () => operations[16],
      AddSavedRetailAddressFromProfileEffect: () => operations[16],
      AssignCounterpartyPriceGroup: () => operations[11],
      AssignCustomerPriceGroup: () => operations[10],
      CreateCounterpartyProfile: () => operations[9],
      CreateCounterpartyProfileFromCounterparty: () => operations[9],
      CustomerGroupCreate: () => operations[4],
      CustomerGroupMembership: () => operations[6],
      CustomerGroupUpdate: () => operations[5],
      CustomerProfileIco: () => operations[7],
      EndPartyContactPoint: () => operations[15],
      EnsureRetailProfile: () => operations[8],
      EnsureRetailProfileFromParty: () => operations[8],
      ImportBuyerVatStatus: () => buyerVatOperation,
      ImportBuyerVatStatusFromCounterparty: () => buyerVatOperation,
      OnboardCounterpartyCustomer: () => operations[12],
      OnboardCounterpartyCustomerFromParty: () => operations[12],
      OrganizationCustomerProfileIco: () => operations[19],
      OrganizationCustomerProfileIcoFromProfileEffect: () => operations[19],
      PartyCorrect: () => operations[3],
      PartyCreate: () => operations[0],
      PartyMatch: () => operations[1],
      PartyUpdate: () => operations[2],
      RemoveSavedAddress: () => operations[18],
      UpdateOrganizationNameFromParty: () => operations[2],
      UpdatePartyContactPoint: () => operations[14],
      UpdateSavedAddress: () => operations[17],
    }),
    Match.exhaustive,
  );

const decodeIntent = (input: SymmyEffectAdapterInput, operation: Operation) =>
  Schema.decodeUnknownEffect(SymmyPartyCommerceIntentSchema, { onExcessProperty: 'error' })(input.effect.intent).pipe(
    Effect.mapError(symmyJobWorkerUnavailable),
    Effect.flatMap((intent) =>
      operationForIntent(intent).entrypointKey === operation.entrypointKey &&
      symmyPartyCommerceIntentMatchesEffect(input, intent)
        ? Effect.succeed(intent)
        : Effect.fail(symmyJobWorkerUnavailable()),
    ),
  );

const unavailableRecovery = { status: 'unavailable' as const };
const matchedPartyStatus = (value: 'MATCHED' | 'NO_MATCH' | 'AMBIGUOUS'): Status =>
  Match.value(value).pipe(
    Match.when('MATCHED', () => 'accepted_no_change' as const),
    Match.when('NO_MATCH', () => 'unresolved' as const),
    Match.when('AMBIGUOUS', () => 'ambiguous' as const),
    Match.exhaustive,
  );
const membershipChanged = (value: { readonly items: readonly { readonly outcome: string }[] }) =>
  value.items.some((item) => item.outcome === 'ASSIGNED' || item.outcome === 'ENDED');

type PartyCreatedReceipt = Extract<
  typeof SymmyPartyCommerceOwnerReceiptSchema.Encoded,
  { readonly _tag: 'PartyCreated' }
>;
type PartyMatchedReceipt = Extract<
  typeof SymmyPartyCommerceOwnerReceiptSchema.Encoded,
  { readonly _tag: 'PartyMatched' }
>;
const ownerReceiptMatchesTenant = (receipt: typeof SymmyPartyCommerceOwnerReceiptSchema.Type, tenantId: string) =>
  Match.value(receipt).pipe(
    Match.tags({
      CounterpartyCustomerOnboarded: (value) =>
        value.partyRef.tenantId === tenantId &&
        value.counterpartyRef.tenantId === tenantId &&
        (value.legalEntityRef === undefined || value.legalEntityRef.tenantId === tenantId) &&
        (value.rolePeriodRef === undefined || value.rolePeriodRef.tenantId === tenantId),
      CounterpartyProfileCreated: (value) =>
        value.profileRef.tenantId === tenantId && value.counterpartyRef.tenantId === tenantId,
      PartyContactPointAdded: (value) =>
        value.partyRef.tenantId === tenantId && value.contactPointRef.tenantId === tenantId,
      PartyCreated: (value) => value.partyRef.tenantId === tenantId,
      PartyMatched: (value) => value.partyRef.tenantId === tenantId,
      RetailProfileEnsured: (value) => value.profileRef.tenantId === tenantId && value.partyRef.tenantId === tenantId,
    }),
    Match.exhaustive,
  );

const saveOwnerReceipt = Effect.fn('SymmyPartyCommerceAdapters.saveReceipt')(function* saveOwnerReceipt(
  input: SymmyEffectAdapterInput,
  receipt: typeof SymmyPartyCommerceOwnerReceiptSchema.Encoded,
) {
  const original = input.originalOwnerReceipt;
  const retainedReceipt = Match.value({ original, receipt }).pipe(
    Match.when(
      { original: { _tag: 'CounterpartyCustomerOnboarded' }, receipt: { _tag: 'CounterpartyCustomerOnboarded' } },
      (value) => {
        let restored: typeof value.receipt = Struct.omit(value.receipt, ['legalEntityRef', 'rolePeriodRef']);
        if (value.original.legalEntityRef !== undefined) {
          restored = { ...restored, legalEntityRef: value.original.legalEntityRef };
        }
        if (value.original.rolePeriodRef !== undefined) {
          restored = { ...restored, rolePeriodRef: value.original.rolePeriodRef };
        }
        return restored;
      },
    ),
    Match.orElse((value) => value.receipt),
  );
  const decoded = yield* Schema.decodeUnknownEffect(SymmyPartyCommerceOwnerReceiptSchema)(retainedReceipt).pipe(
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  const sameTenant = ownerReceiptMatchesTenant(decoded, input.effect.ref.occurrence.record.route.tenantId);
  if (!sameTenant) {
    return yield* symmyJobWorkerUnavailable();
  }
  return yield* input.recordOwnerReceipt(decoded);
});

const recordCreatedParty = (
  input: SymmyEffectAdapterInput,
  result: typeof CreatePartyResultSchema.Type,
  actionInvocationId?: string,
) =>
  Match.value(result).pipe(
    Match.when({ outcome: 'CREATED' }, (created) => {
      const receipt: PartyCreatedReceipt = { _tag: 'PartyCreated', partyRef: created.partyRef };
      return saveOwnerReceipt(input, actionInvocationId === undefined ? receipt : { ...receipt, actionInvocationId });
    }),
    Match.when({ outcome: 'MATCHED_EXISTING' }, (matched) => {
      const receipt: PartyMatchedReceipt = { _tag: 'PartyMatched', partyRef: matched.partyRef };
      return saveOwnerReceipt(input, actionInvocationId === undefined ? receipt : { ...receipt, actionInvocationId });
    }),
    Match.orElse(() => Effect.void),
  );
const sendPartyCreate = Effect.fn('SymmyPartyCommerceAdapters.PartyCreate')(function* sendPartyCreate(
  input: SymmyEffectAdapterInput,
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'PartyCreate' }>,
  context: Pick<Effect.Success<ReturnType<typeof freshOwnerContext>>, 'authorization' | 'partyOptions'>,
  actionInvocationId?: string,
) {
  const payload = yield* Schema.decodeUnknownEffect(CreatePartyPayloadSchema)(intent.payload);
  const result = yield* createPartyWithAuthorization(payload, context.authorization, context.partyOptions);
  yield* recordCreatedParty(input, result, actionInvocationId);
  return yield* outcome(input, createdPartyStatus(result.outcome));
});
const recordMatchedParty = Effect.fn('SymmyPartyCommerceAdapters.recordMatchedParty')(function* recordMatchedParty(
  input: SymmyEffectAdapterInput,
  result: typeof MatchPartyResultSchema.Type,
  actionInvocationId?: string,
) {
  if (result.outcome !== 'MATCHED') {
    return yield* Effect.void;
  }
  const [partyRef] = result.candidateParties;
  if (result.candidateParties.length !== 1 || partyRef === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  const receipt: PartyMatchedReceipt = { _tag: 'PartyMatched', partyRef };
  return yield* saveOwnerReceipt(
    input,
    actionInvocationId === undefined ? receipt : { ...receipt, actionInvocationId },
  );
});

const recoverParty = Effect.fn('SymmyPartyCommerceAdapters.recoverParty')(function* recoverParty(
  crypto: SecureRandom.SecureRandom['Service'],
  input: CommittedOwnerInput,
  operation: (typeof PartySourceEffectReceiptRequestSchema.Type)['operation'],
  intent: SymmyPartyCommerceIntent,
) {
  const request = yield* Schema.decodeUnknownEffect(PartySourceEffectReceiptRequestSchema)({
    operation,
    payload: intent.payload,
  }).pipe(
    Effect.tapError((failure) =>
      traceProfileStage('recovery-party-request-invalid', Schema.decodeUnknownOption(DiagnosticFailureSchema)(failure)),
    ),
  );
  const requestHash = yield* readRequestHash(PartySourceEffectReceiptRequestSchema, request).pipe(
    Effect.tapError((failure) =>
      traceProfileStage(
        'recovery-party-request-hash-invalid',
        Schema.decodeUnknownOption(DiagnosticFailureSchema)(failure),
      ),
    ),
  );
  const authorized = yield* freshRecoveryContext(
    crypto,
    input,
    'party.registry.party-source-effect-receipt.read',
    party,
    'party.registry.api.party-source-effect-receipt',
    requestHash,
  ).pipe(
    Effect.tapError((failure) =>
      traceProfileStage(
        'recovery-party-authority-failed',
        Schema.decodeUnknownOption(DiagnosticFailureSchema)(failure),
      ),
    ),
  );
  if (Option.isNone(authorized)) {
    return unavailableRecovery;
  }
  const context = authorized.value;
  const receipt = yield* executePartySourceEffectReceiptWithAuthorization(
    request,
    context.authorization,
    context.requestCorrelation,
    context.options,
  ).pipe(
    Effect.tapError((failure) =>
      traceProfileStage('recovery-party-read-failed', Schema.decodeUnknownOption(DiagnosticFailureSchema)(failure)),
    ),
  );
  if (
    receipt.outcome !== 'COMMITTED' ||
    receipt.operation !== operation ||
    receipt.actionInvocationId !== context.originalActionInvocationId
  ) {
    yield* traceProfileStage('recovery-party-receipt-not-exactly-committed');
    return unavailableRecovery;
  }
  if (receipt.operation === 'UPDATE') {
    if (
      request.operation !== 'UPDATE' ||
      !Schema.toEquivalence(PartyRefSchema)(request.payload.partyRef, receipt.result.partyRef)
    ) {
      return unavailableRecovery;
    }
    const status = changedStatus(receipt.result.revision !== request.payload.expectedRevision);
    return { outcome: yield* outcome(input, status), status: 'settled' as const };
  }
  yield* Match.value(receipt).pipe(
    Match.when({ operation: 'CREATE' }, (original) =>
      recordCreatedParty(input, original.result, original.actionInvocationId),
    ),
    Match.when({ operation: 'MATCH' }, (original) =>
      recordMatchedParty(input, original.result, original.actionInvocationId),
    ),
    Match.when({ operation: 'ONBOARD_COUNTERPARTY_CUSTOMER' }, (original) =>
      saveOwnerReceipt(input, {
        _tag: 'CounterpartyCustomerOnboarded',
        actionInvocationId: original.actionInvocationId,
        counterpartyRef: original.result.counterpartyRef,
        legalEntityRef: original.result.legalEntityRef,
        partyRef: original.result.partyRef,
        rolePeriodRef: original.result.rolePeriodRef,
      }),
    ),
    Match.when({ operation: 'ADD_CONTACT_POINT' }, (original) =>
      saveOwnerReceipt(input, {
        _tag: 'PartyContactPointAdded',
        actionInvocationId: original.actionInvocationId,
        contactPointRef: original.result.contactPointRef,
        partyRef: original.result.partyRef,
        revision: original.result.revision,
      }),
    ),
    Match.orElse(() => Effect.void),
  );
  const status = Match.value(receipt).pipe(
    Match.when({ operation: 'CREATE' }, (created) => createdPartyStatus(created.result.outcome)),
    Match.when({ operation: 'MATCH' }, (matched) => matchedPartyStatus(matched.result.outcome)),
    Match.when({ operation: 'ONBOARD_COUNTERPARTY_CUSTOMER' }, (original) =>
      changedStatus(original.result.counterpartyCreated || original.result.rolePeriodCreated),
    ),
    Match.when({ operation: 'ADD_CONTACT_POINT' }, (original) => changedStatus(original.result.changed)),
    Match.when({ operation: 'UPDATE_CONTACT_POINT' }, (original) => changedStatus(original.result.changed)),
    Match.when({ operation: 'END_CONTACT_POINT' }, (original) => changedStatus(original.result.changed)),
    Match.orElse(() => 'accepted_change' as const),
  );
  return { outcome: yield* outcome(input, status), status: 'settled' as const };
});

/**
 * Core keeps the reply of a committed Action and answers a retry with the same key, principal and request with it;
 * nothing runs again. So a create-party whose reply was lost is settled by sending the pinned request once more.
 * The resend repeats only the pinned identity: freshOwnerContext requires the pinned executor and recomputes the
 * request hash against the pinned one. A commit Core holds no saved reply for (made before Core saved replies,
 * past the recovery window, with an unstorable reply, or a replay Core refuses) answers ActionAlreadyCommitted; the
 * Party receipt Read for the pinned invocation then settles it. Every other failure stays unavailable.
 */
const replayCommittedPartyCreate = Effect.fn('SymmyPartyCommerceAdapters.replayCommittedPartyCreate')(
  function* replayCommittedPartyCreate(
    crypto: SecureRandom.SecureRandom['Service'],
    input: CommittedOwnerInput,
    intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'PartyCreate' }>,
  ) {
    if (
      input.originalExecutorPrincipalId === undefined ||
      input.originalRequestHash === undefined ||
      input.originalAuthContextRef === undefined
    ) {
      return unavailableRecovery;
    }
    const selected = operationForIntent(intent);
    const context = yield* freshOwnerContext(crypto, input, selected.declaration, selected.moduleId, true, intent);
    return yield* sendPartyCreate(input, intent, context, input.committedInvocationId).pipe(
      Effect.map((replayed) => ({ outcome: replayed, status: 'settled' as const })),
      Effect.catchTag('PartyCommandAlreadyCommittedProblem', () => recoverParty(crypto, input, 'CREATE', intent)),
      // Core replays a committed rejection with its saved reply: Party refused this create for good.
      Effect.catchIf(ownerRefused, () =>
        outcome(input, 'denied').pipe(Effect.map((denied) => ({ outcome: denied, status: 'settled' as const }))),
      ),
    );
  },
);

/** Proves an acknowledged write is the succeeded Core invocation of its pinned request, and records it once. */
const proveCommittedInvocation = Effect.fn('SymmyPartyCommerceAdapters.proveCommittedInvocation')(
  function* proveCommittedInvocation(input: SymmyEffectAdapterInput) {
    if (
      input.originalExecutorPrincipalId === undefined ||
      input.originalRequestHash === undefined ||
      input.originalAuthContextRef === undefined
    ) {
      return yield* symmyJobWorkerUnavailable();
    }
    yield* traceProfileStage('native-fact-enter');
    const original = yield* input
      .readOriginalActionInvocation({
        actionKey: input.effect.ref.operation.entrypointKey,
        idempotencyKey: input.effect.ref.effectId,
        originalPrincipalId: input.originalExecutorPrincipalId,
        requestHash: input.originalRequestHash,
      })
      .pipe(Effect.mapError(symmyJobWorkerUnavailable));
    if (Option.isNone(original) || original.value.status !== 'succeeded') {
      yield* traceProfileStage('native-fact-not-succeeded');
      return yield* symmyJobWorkerUnavailable();
    }
    if (input.originalInvocationId !== undefined && input.originalInvocationId !== original.value.actionInvocationId) {
      return yield* symmyJobWorkerUnavailable();
    }
    yield* input.recordInvocationId(original.value.actionInvocationId).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    yield* traceProfileStage('native-fact-recorded');
    return original.value.actionInvocationId;
  },
);

const captureAcknowledgedNativeInvocation = Effect.fn('SymmyPartyCommerceAdapters.captureAcknowledgedInvocation')(
  function* captureAcknowledged(input: SymmyEffectAdapterInput, result: typeof SymmyEffectOutcomeSchema.Type) {
    if (
      Schema.is(Schema.Literals(['accepted_change', 'accepted_no_change', 'duplicate', 'ambiguous', 'unresolved']))(
        result.status,
      )
    ) {
      yield* proveCommittedInvocation(input);
    }
    return result;
  },
);

/**
 * A Contact reply carries what its committed receipt says of the change, so nothing reads the receipt back. A reply
 * Core saved before the owner said so proves its invocation only; recovery then settles it from that receipt.
 */
const contactOutcome = Effect.fn('SymmyPartyCommerceAdapters.contactOutcome')(function* contactOutcome(
  input: SymmyEffectAdapterInput,
  reply: { readonly sourceChanged?: boolean },
) {
  if (reply.sourceChanged === undefined) {
    yield* proveCommittedInvocation(input);
    return yield* symmyJobWorkerUnavailable();
  }
  return yield* outcome(input, changedStatus(reply.sourceChanged));
});

const dependencyReceipt = Effect.fn('SymmyPartyCommerceAdapters.dependencyReceipt')(function* dependencyReceipt(
  input: SymmyEffectAdapterInput,
  reference: { readonly effectKey: string; readonly itemKey: string },
) {
  const parents = input.dependencies.filter(
    (parent) => parent.itemKey === reference.itemKey && parent.effect.effectKey === reference.effectKey,
  );
  const [parent] = parents;
  if (
    parents.length !== 1 ||
    parent === undefined ||
    parent.state !== 'settled' ||
    Option.isNone(parent.outcome) ||
    !Schema.is(Schema.Literals(['accepted_change', 'accepted_no_change', 'duplicate']))(parent.outcome.value.status) ||
    parent.effect.ref.occurrence.record.route.tenantId !== input.effect.ref.occurrence.record.route.tenantId ||
    !('effectId' in parent.outcome.value) ||
    parent.outcome.value.effectId !== parent.effect.ref.effectId ||
    parent.outcome.value.owner !== parent.effect.ref.operation.moduleId ||
    parent.effect.ref.operation.schemaVersion !== '1' ||
    !(input.effect.dependsOn ?? []).some((dependency) =>
      Schema.is(Schema.String)(dependency)
        ? dependency === reference.effectKey && parent.effect.itemId === input.effect.itemId
        : dependency.effectKey === reference.effectKey && dependency.itemKey === reference.itemKey,
    )
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  const receipt = yield* (parent.ownerReceipt ?? Option.none()).pipe(
    Option.getOrUndefined,
    Schema.decodeUnknownEffect(SymmyPartyCommerceOwnerReceiptSchema),
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  const expectedOperation = Match.value(receipt).pipe(
    Match.tags({
      CounterpartyCustomerOnboarded: () => 'party.registry.counterparty-customer-onboard',
      CounterpartyProfileCreated: () => 'commerce.customer-context.create-counterparty-purchasing-profile',
      PartyContactPointAdded: () => 'party.registry.add-contact-point',
      PartyCreated: () => createPartyActionKey,
      PartyMatched: () =>
        parent.effect.ref.operation.entrypointKey === createPartyActionKey
          ? createPartyActionKey
          : 'party.registry.match-party',
      RetailProfileEnsured: () => 'commerce.customer-context.ensure-retail-customer-profile',
    }),
    Match.exhaustive,
  );
  if (
    parent.effect.ref.operation.entrypointKey !== expectedOperation ||
    !ownerReceiptMatchesTenant(receipt, input.effect.ref.occurrence.record.route.tenantId)
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  return receipt;
});
const partyDependencyReceipt = Effect.fn('SymmyPartyCommerceAdapters.partyDependency')(function* partyDependency(
  input: SymmyEffectAdapterInput,
  reference: { readonly effectKey: string; readonly itemKey: string },
) {
  const receipt = yield* dependencyReceipt(input, reference);
  return yield* Match.value(receipt).pipe(
    Match.tag('PartyCreated', 'PartyMatched', (value) => Effect.succeed(value)),
    Match.orElse(() => Effect.fail(symmyJobWorkerUnavailable())),
  );
});
const contactDependencyReceipt = Effect.fn('SymmyPartyCommerceAdapters.contactDependency')(function* contactDependency(
  input: SymmyEffectAdapterInput,
  reference: { readonly effectKey: string; readonly itemKey: string },
) {
  const receipt = yield* dependencyReceipt(input, reference);
  return yield* Match.value(receipt).pipe(
    Match.tag('PartyContactPointAdded', (value) => Effect.succeed(value)),
    Match.orElse(() => Effect.fail(symmyJobWorkerUnavailable())),
  );
});
const counterpartyDependencyReceipt = Effect.fn('SymmyPartyCommerceAdapters.counterpartyDependency')(
  function* counterpartyDependency(
    input: SymmyEffectAdapterInput,
    reference: { readonly effectKey: string; readonly itemKey: string },
  ) {
    const receipt = yield* dependencyReceipt(input, reference);
    return yield* Match.value(receipt).pipe(
      Match.tag('CounterpartyCustomerOnboarded', (value) => Effect.succeed(value)),
      Match.orElse(() => Effect.fail(symmyJobWorkerUnavailable())),
    );
  },
);
const organizationResolvedIntent = Effect.fn('SymmyPartyCommerceAdapters.organizationResolvedIntent')(
  function* organizationResolvedIntent(input: SymmyEffectAdapterInput, resolved: SymmyPartyCommerceIntent) {
    const native = Match.value(resolved).pipe(
      Match.tag('OnboardCounterpartyCustomer', 'CreateCounterpartyProfile', (value) => Option.some(value)),
      Match.orElse(() => Option.none()),
    );
    if (input.acceptedPlan === undefined || Option.isNone(native)) {
      return resolved;
    }
    const projection = yield* projectSymmyOrganizationAcceptedEffect(input.acceptedPlan, input.effect);
    if (Option.isNone(projection)) {
      return resolved;
    }
    const originalAdmissionInvocationId = input.context?.originatorInvocationId ?? input.admission?.actionInvocationId;
    const witness = yield* Schema.decodeUnknownEffect(SymmySourceOrganizationWitnessSchema)({
      effectId: input.effect.ref.effectId,
      originalAdmissionInvocationId,
      semanticInputDigest: projection.value.inputDigest,
      semanticProjectionVersion: projection.value.projectionVersion,
    }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    return { ...native.value, payload: { ...native.value.payload, sourceOrganizationWitness: witness } };
  },
);
const canResolvePendingEffect = (input: SymmyEffectAdapterInput) =>
  input.canExecuteNewEffects &&
  input.originalExecutorPrincipalId === undefined &&
  input.originalInvocationId === undefined &&
  input.originalRequestHash === undefined &&
  input.effect.ref.originalTarget === undefined;

/**
 * Whether the acknowledged create of this job made the Party, and made it with this very name. A Party the create only
 * matched was named by an earlier import or by staff, so its name still has to be compared with its owner.
 */
const createdWithName = (
  parent: Effect.Success<ReturnType<typeof partyDependencyReceipt>>,
  acceptedParent: typeof SymmyPinnedEffectSchema.Type,
  businessName: string,
) =>
  Match.value(parent).pipe(
    Match.tag('PartyCreated', () =>
      Schema.decodeUnknownOption(SymmyPartyCommerceIntentSchema, { onExcessProperty: 'error' })(
        acceptedParent.intent,
      ).pipe(
        Option.exists((intent) =>
          Match.value(intent).pipe(
            Match.tag('PartyCreate', ({ payload }) => payload.candidate.businessName === businessName),
            Match.orElse(() => false),
          ),
        ),
      ),
    ),
    Match.tag('PartyMatched', () => false),
    Match.exhaustive,
  );

/** Resolve once from the exact accepted company-name DAG and acknowledged Party, never from names or email. */
const resolveOrganizationName = Effect.fn('SymmyPartyCommerceAdapters.resolveOrganizationName')(function* resolveName(
  crypto: SecureRandom.SecureRandom['Service'],
  input: SymmyEffectAdapterInput,
  pending: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'UpdateOrganizationNameFromParty' }>,
) {
  if (
    !canResolvePendingEffect(input) ||
    input.acceptedPlan === undefined ||
    input.originalAuthContextRef !== undefined ||
    Option.isNone(yield* projectSymmyOrganizationAcceptedEffect(input.acceptedPlan, input.effect))
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  const acceptedParents = input.acceptedPlan.items.flatMap((item) =>
    item.itemKey === pending.fromPartyEffect.itemKey
      ? item.effects.filter((candidate) => candidate.effectKey === pending.fromPartyEffect.effectKey)
      : [],
  );
  const acknowledgedParents = input.dependencies.filter(
    (candidate) =>
      candidate.itemKey === pending.fromPartyEffect.itemKey &&
      candidate.effect.effectKey === pending.fromPartyEffect.effectKey,
  );
  const [acceptedParent] = acceptedParents;
  const [acknowledgedParent] = acknowledgedParents;
  if (
    acceptedParents.length !== 1 ||
    acknowledgedParents.length !== 1 ||
    acceptedParent === undefined ||
    acknowledgedParent === undefined ||
    !Schema.toEquivalence(SymmyPinnedEffectSchema)(acceptedParent, acknowledgedParent.effect)
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  const parent = yield* partyDependencyReceipt(input, pending.fromPartyEffect);
  if (createdWithName(parent, acceptedParent, pending.payload.businessName)) {
    return yield* new SymmyOwnerAnswerSettles({ status: 'accepted_no_change' });
  }
  const [assertion] = pending.payload.subjectEvidence;
  const sourceRecord = { recordId: assertion.recordId, source: assertion.source };
  const request = yield* Schema.decodeUnknownEffect(OrganizationRecordFactsRequestSchema)({
    includeSourceNameOwnership: true,
    partyRef: parent.partyRef,
    sourceRecord,
    target: 'PARTY',
  }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  const context = yield* freshOwnerContext(
    crypto,
    input,
    'party.registry.organization-record-facts.read',
    party,
    false,
    undefined,
    'party.registry.api.organization-record-facts',
  );
  const facts = yield* executeOrganizationRecordFactsWithAuthorization(
    request,
    context.authorization,
    context.requestCorrelation,
    context.options,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  // Archived, merged or no longer an organization: the write of its name would be refused the same way.
  if (facts.outcome === 'NOT_CURRENT_ORGANIZATION') {
    return yield* new SymmyOwnerAnswerSettles({ status: 'denied' });
  }
  if (
    facts.outcome !== 'CURRENT_ORGANIZATION' ||
    !Schema.toEquivalence(PartyRefSchema)(facts.partyRef, parent.partyRef) ||
    facts.sourceNameOwnership === undefined
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  const ownership = facts.sourceNameOwnership;
  if (
    ownership.outcome === 'SOURCE_OWNED' &&
    !Schema.toEquivalence(OrganizationSourceRecordSchema)(ownership.sourceRecord, sourceRecord)
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  // This selector is optimistic metadata, not authority. The native writer rederives ownership after locking;
  // unowned input must reach that writer so an identical staff-owned name can be acknowledged without claiming it.
  const selector =
    ownership.outcome === 'SOURCE_OWNED'
      ? { assertionId: ownership.assertionId, assertionRevision: ownership.assertionRevision }
      : ownership.currentAssertion;
  // Staff ended or scheduled this name, so there is no current one for the source to correct.
  if (selector === null) {
    return yield* new SymmyOwnerAnswerSettles({ status: 'conflict' });
  }
  const payload = yield* Schema.decodeUnknownEffect(OrganizationBusinessUpdateInputSchema, {
    onExcessProperty: 'error',
  })({
    ...pending.payload,
    expectedRevision: facts.partyRevision,
    expectedSourceNameAssertion: selector,
    partyRef: parent.partyRef,
  }).pipe(
    Effect.flatMap(Schema.encodeEffect(OrganizationBusinessUpdateInputSchema)),
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  return Option.some<SymmyPartyCommerceIntent>({ _tag: 'PartyUpdate', payload });
});

const resolveDependencies = Effect.fn('SymmyPartyCommerceAdapters.resolveDependencies')(function* resolveDependencies(
  crypto: SecureRandom.SecureRandom['Service'],
  input: SymmyEffectAdapterInput,
) {
  const intent = yield* Schema.decodeUnknownEffect(SymmyPartyCommerceIntentSchema, { onExcessProperty: 'error' })(
    input.effect.intent,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  const resolved = yield* Match.value(intent).pipe(
    Match.tags({
      AddPartyContactPointFromParty: Effect.fn('SymmyPartyCommerceAdapters.resolveContact')(
        function* resolveContact(pending) {
          return Option.some<SymmyPartyCommerceIntent>(
            resolveSymmyContactPointParty(pending, yield* partyDependencyReceipt(input, pending.fromPartyEffect)),
          );
        },
      ),
      AddSavedCounterpartyAddressFromOwnerReceipts: Effect.fn('SymmyPartyCommerceAdapters.resolveCounterpartyAddress')(
        function* resolveCounterpartyAddress(pending) {
          const found = yield* dependencyReceipt(input, pending.fromProfileEffect);
          const profile = yield* Match.value(found).pipe(
            Match.tag('CounterpartyProfileCreated', (value) => Effect.succeed(value)),
            Match.orElse(() => Effect.fail(symmyJobWorkerUnavailable())),
          );
          const resolvedAddress = resolveSymmyCounterpartySavedAddress(
            pending,
            profile,
            yield* contactDependencyReceipt(input, pending.fromContactPointEffect),
            yield* counterpartyDependencyReceipt(input, pending.fromCounterpartyEffect),
          );
          if (Option.isNone(resolvedAddress)) {
            return yield* symmyJobWorkerUnavailable();
          }
          return Option.some<SymmyPartyCommerceIntent>(resolvedAddress.value);
        },
      ),
      AddSavedCounterpartyAddressFromProfileEffect: Effect.fn(
        'SymmyPartyCommerceAdapters.resolveCounterpartyProfileAddress',
      )(function* resolveCounterpartyProfileAddress(pending) {
        const profile = yield* Match.value(yield* dependencyReceipt(input, pending.fromProfileEffect)).pipe(
          Match.tag('CounterpartyProfileCreated', (value) => Effect.succeed(value)),
          Match.orElse(() => Effect.fail(symmyJobWorkerUnavailable())),
        );
        const resolvedAddress = resolveSymmyCounterpartySavedAddressFromProfile(
          pending,
          profile,
          yield* counterpartyDependencyReceipt(input, pending.fromCounterpartyEffect),
        );
        if (Option.isNone(resolvedAddress)) {
          return yield* symmyJobWorkerUnavailable();
        }
        return Option.some<SymmyPartyCommerceIntent>(resolvedAddress.value);
      }),
      AddSavedRetailAddressFromOwnerReceipts: Effect.fn('SymmyPartyCommerceAdapters.resolveRetailAddress')(
        function* resolveRetailAddress(pending) {
          const found = yield* dependencyReceipt(input, pending.fromProfileEffect);
          const profile = yield* Match.value(found).pipe(
            Match.tag('RetailProfileEnsured', (value) => Effect.succeed(value)),
            Match.orElse(() => Effect.fail(symmyJobWorkerUnavailable())),
          );
          const resolvedAddress = resolveSymmyRetailSavedAddress(
            pending,
            profile,
            yield* contactDependencyReceipt(input, pending.fromContactPointEffect),
          );
          if (Option.isNone(resolvedAddress)) {
            return yield* symmyJobWorkerUnavailable();
          }
          return Option.some<SymmyPartyCommerceIntent>(resolvedAddress.value);
        },
      ),
      AddSavedRetailAddressFromProfileEffect: Effect.fn('SymmyPartyCommerceAdapters.resolveRetailProfileAddress')(
        function* resolveRetailProfileAddress(pending) {
          const profile = yield* Match.value(yield* dependencyReceipt(input, pending.fromProfileEffect)).pipe(
            Match.tag('RetailProfileEnsured', (value) => Effect.succeed(value)),
            Match.orElse(() => Effect.fail(symmyJobWorkerUnavailable())),
          );
          const resolvedAddress = resolveSymmyRetailSavedAddressFromProfile(pending, profile);
          if (Option.isNone(resolvedAddress)) {
            return yield* symmyJobWorkerUnavailable();
          }
          return Option.some<SymmyPartyCommerceIntent>(resolvedAddress.value);
        },
      ),
      CreateCounterpartyProfileFromCounterparty: Effect.fn('SymmyPartyCommerceAdapters.resolveCounterpartyProfile')(
        function* resolveCounterpartyProfile(pending) {
          return Option.some<SymmyPartyCommerceIntent>(
            resolveSymmyCounterpartyProfileCounterparty(
              pending,
              yield* counterpartyDependencyReceipt(input, pending.fromCounterpartyEffect),
            ),
          );
        },
      ),
      EnsureRetailProfileFromParty: Effect.fn('SymmyPartyCommerceAdapters.resolveRetail')(
        function* resolveRetail(pending) {
          return Option.some<SymmyPartyCommerceIntent>(
            resolveSymmyRetailProfileParty(pending, yield* partyDependencyReceipt(input, pending.fromPartyEffect)),
          );
        },
      ),
      ImportBuyerVatStatusFromCounterparty: Effect.fn('SymmyPartyCommerceAdapters.resolveBuyerVat')(
        function* resolveBuyerVat(pending) {
          const parent = pending.fromCounterpartyEffect;
          const [{ counterpartyRef }, profile] = yield* Effect.all(
            [
              counterpartyDependencyReceipt(input, parent),
              dependencyReceipt(input, { effectKey: 'counterparty-profile', itemKey: parent.itemKey }),
            ],
            { concurrency: 2 },
          );
          if (
            !Predicate.isTagged(profile, 'CounterpartyProfileCreated') ||
            profile.counterpartyRef.resourceId !== counterpartyRef.resourceId
          ) {
            return yield* symmyJobWorkerUnavailable();
          }
          return Option.some<SymmyPartyCommerceIntent>({
            _tag: 'ImportBuyerVatStatus',
            payload: {
              ...pending.payload,
              counterpartyRef: counterpartyRef.resourceId,
              sourceEffectId: input.effect.ref.effectId,
            },
          });
        },
      ),
      OnboardCounterpartyCustomerFromParty: Effect.fn('SymmyPartyCommerceAdapters.resolveOnboard')(
        function* resolveOnboard(pending) {
          return Option.some<SymmyPartyCommerceIntent>(
            resolveSymmyCounterpartyOnboardParty(
              pending,
              yield* partyDependencyReceipt(input, pending.fromPartyEffect),
            ),
          );
        },
      ),
      OrganizationCustomerProfileIcoFromProfileEffect: Effect.fn('SymmyPartyCommerceAdapters.resolveProfileIco')(
        function* resolveProfileIco(pending) {
          const profile = yield* Match.value(yield* dependencyReceipt(input, pending.fromProfileEffect)).pipe(
            Match.tag('CounterpartyProfileCreated', (value) => Effect.succeed(value)),
            Match.orElse(() => Effect.fail(symmyJobWorkerUnavailable())),
          );
          return Option.some<SymmyPartyCommerceIntent>(
            resolveSymmyOrganizationProfileIco(pending, profile, input.effect.ref.effectId),
          );
        },
      ),
      UpdateOrganizationNameFromParty: (pending) => resolveOrganizationName(crypto, input, pending),
    }),
    Match.orElse(() => Effect.succeed(Option.none<SymmyPartyCommerceIntent>())),
  );
  if (Option.isNone(resolved)) {
    return input;
  }
  if (!canResolvePendingEffect(input)) {
    return yield* symmyJobWorkerUnavailable();
  }
  // The company ICO is a write to one profile, so its resolved effect names that profile as its original target.
  const resolvedTarget = Match.value(resolved.value).pipe(
    Match.tag('OrganizationCustomerProfileIco', (value) => ({ originalTarget: value.payload.profileRef })),
    Match.tag('PartyUpdate', (value) => ({ originalTarget: value.payload.partyRef })),
    Match.orElse(() => ({})),
  );
  const effect = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
    ...input.effect,
    intent: yield* organizationResolvedIntent(input, resolved.value),
    ref: { ...input.effect.ref, ...resolvedTarget },
  }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  if (
    !symmyPartyCommerceIntentMatchesEffect(
      { ...input, effect },
      effect.intent === undefined
        ? resolved.value
        : yield* Schema.decodeUnknownEffect(SymmyPartyCommerceIntentSchema)(effect.intent).pipe(
            Effect.mapError(symmyJobWorkerUnavailable),
          ),
    )
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  yield* input.recordResolvedEffect(effect);
  return { ...input, effect };
});

const currentOrganizationIcoTarget = Effect.fn('SymmyPartyCommerceAdapters.currentOrganizationIcoTarget')(
  function* currentOrganizationIcoTarget(
    crypto: SecureRandom.SecureRandom['Service'],
    input: SymmyEffectAdapterInput,
    intent: SymmyPartyCommerceIntent,
  ) {
    const organization = Match.value(intent).pipe(
      Match.tag('OrganizationCustomerProfileIco', (value) => Option.some(value)),
      Match.orElse(() => Option.none()),
    );
    if (Option.isNone(organization)) {
      return yield* Effect.void;
    }
    if (input.legalEntityId === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    const { payload, sourceReference } = organization.value;
    const request = yield* Schema.decodeUnknownEffect(CustomerProfileSourceRequestSchema)({
      issuer: sourceReference.source.issuer,
      mappingRevision: input.effect.ref.mappingVersion,
      mode: 'CURRENT',
      namespace: sourceReference.source.namespace,
      recordId: sourceReference.recordId,
      recordType: sourceReference.source.recordType,
      route: { id: sourceReference.source.routeRef, revision: input.effect.ref.routeRevision },
    }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    const context = yield* freshOwnerContext(
      crypto,
      input,
      customerProfileSourceDeclaration,
      commerce,
      false,
      undefined,
      customerProfileSourceRead,
    );
    const current = yield* executeCustomerProfileSourceWithAuthorization(
      request,
      context.authorization,
      context.requestCorrelation,
      context.options,
    ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    const valid = Match.value(current).pipe(
      Match.tag(
        'CURRENT',
        (value) =>
          // Under source-sync processing (AKROS) the owner names no ICO classification; its own company ICO Action
          // still decides the write, so only the personal classification is refused here.
          (value.item.icoAuthority === 'ORGANIZATION' ||
            (value.item.icoAuthority === undefined && value.item.sourceProcessingMode === 'SOURCE_SYNC')) &&
          value.item.partyRef.tenantId === payload.profileRef.tenantId &&
          value.item.profile.subject.kind === 'COUNTERPARTY' &&
          value.item.profile.profileRef.kind === 'COUNTERPARTY' &&
          value.item.profile.profileRef.resourceId === payload.profileRef.resourceId &&
          value.item.profile.profileRef.tenantId === payload.profileRef.tenantId &&
          value.item.source.issuer === request.issuer &&
          value.item.source.namespace === request.namespace &&
          value.item.source.recordType === request.recordType &&
          value.item.source.recordId === sourceReference.recordId &&
          value.item.source.mappingRevision === request.mappingRevision &&
          value.item.source.route.id === request.route.id &&
          value.item.source.route.revision === request.route.revision,
      ),
      Match.orElse(() => false),
    );
    if (!valid) {
      return yield* symmyJobWorkerUnavailable();
    }
    return yield* Effect.void;
  },
);
/** Re-read current Commerce eligibility under the canonical customer source, never the synthetic membership source. */
const currentMembershipCustomer = Effect.fn('SymmyPartyCommerceAdapters.currentMembershipCustomer')(
  function* currentMembershipCustomer(
    crypto: SecureRandom.SecureRandom['Service'],
    input: SymmyEffectAdapterInput,
    intent: SymmyPartyCommerceIntent,
  ) {
    const membership = Match.value(intent).pipe(
      Match.tag('CustomerGroupMembership', (value) => Option.some(value)),
      Match.orElse(() => Option.none()),
    );
    if (Option.isNone(membership)) {
      return true;
    }
    if (input.legalEntityId === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    const { payload } = membership.value;
    const source = symmyMembershipCustomerSource(payload);
    // Only an ERP-id assignment pins a customer source; explicit internal plans already name their profile.
    if (source === undefined) {
      return true;
    }
    const context = yield* freshOwnerContext(
      crypto,
      input,
      customerProfileSourceDeclaration,
      commerce,
      false,
      undefined,
      customerProfileSourceRead,
    );
    return yield* readSymmyGroupMembershipFacts({
      authority: {
        issuer: source.issuer,
        mappingRevision: source.mappingRevision,
        namespace: source.namespace,
        recordType: source.recordType,
        route: source.route,
      },
      read: (request) =>
        executeCustomerProfileSourceWithAuthorization(
          request,
          context.authorization,
          context.requestCorrelation,
          context.options,
        ),
      recordIds: [source.recordId],
      tenantId: payload.profile.profileRef.tenantId,
    }).pipe(
      Effect.map(
        ({ profiles: [current] }) =>
          current !== undefined &&
          Schema.toEquivalence(SymmyGroupMembershipProfileSchema)(current.profile, payload.profile) &&
          (current.processingKind === 'ORG_BUSINESS_REFERENCE') ===
            (payload.processingKind === 'ORG_BUSINESS_REFERENCE'),
      ),
      // Only what the owner answers about this exact customer is definitive: no current profile, Privacy's own
      // refusal of it as the owner's REFUSED result, or an inactive profile. The endpoint's forbidden problem is also
      // what a missing permission, module, operation context, deployment binding or source route authority answers;
      // like an undecodable reply or a failed delegation it says nothing about this customer, so it stays retryable
      // and settles nothing.
      Effect.catchTags({
        SymmyMembershipCustomerRefused: () => Effect.succeed(false),
        SymmyMembershipProfileInactive: () => Effect.succeed(false),
      }),
      Effect.mapError(symmyJobWorkerUnavailable),
    );
  },
);

const currentMembershipDefinition = Effect.fn('SymmyPartyCommerceAdapters.currentMembershipDefinition')(
  function* currentMembershipDefinition(
    crypto: SecureRandom.SecureRandom['Service'],
    input: SymmyEffectAdapterInput,
    intent: SymmyPartyCommerceIntent,
  ) {
    const membership = Match.value(intent).pipe(
      Match.tag('CustomerGroupMembership', (value) => Option.some(value)),
      Match.orElse(() => Option.none()),
    );
    if (Option.isNone(membership)) {
      return yield* Effect.void;
    }
    if (input.routeKey === 'customersBatch') {
      return yield* Effect.void;
    }
    if (input.routeKey !== 'customerGroupCustomersBatch') {
      return yield* symmyJobWorkerUnavailable();
    }
    const { selector } = input;
    const { ref } = input.effect;
    if (
      selector === undefined ||
      selector.kind !== 'CUSTOMER_GROUP' ||
      selector.target === undefined ||
      input.legalEntityId === undefined ||
      selector.source.entityKind !== 'CUSTOMER_GROUP' ||
      selector.source.route.tenantId !== ref.occurrence.record.route.tenantId ||
      selector.source.route.integrationRouteId !== ref.occurrence.record.route.integrationRouteId
    ) {
      return yield* symmyJobWorkerUnavailable();
    }
    const target = yield* Schema.decodeUnknownEffect(CustomerGroupRefSchema)(selector.target).pipe(
      Effect.mapError(symmyJobWorkerUnavailable),
    );
    if (target.tenantId !== selector.source.route.tenantId) {
      return yield* symmyJobWorkerUnavailable();
    }
    const payload = yield* Schema.decodeUnknownEffect(ApplyCustomerGroupMembershipSourcePayloadSchema)(
      membership.value.payload,
    ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    if (payload.operation !== 'ASSIGN') {
      return yield* symmyJobWorkerUnavailable();
    }
    if (!Schema.toEquivalence(CustomerGroupRefSchema)(payload.groupRef, target)) {
      return yield* symmyJobWorkerUnavailable();
    }
    const request = yield* Schema.decodeUnknownEffect(CustomerGroupDefinitionSourceRequestSchema)({
      issuer: selector.source.issuerId,
      mappingRevision: ref.mappingVersion,
      mode: 'CURRENT',
      namespace: selector.source.sourceNamespace,
      recordId: selector.source.sourceRecordId,
      route: { id: selector.source.route.integrationRouteId, revision: ref.routeRevision },
    }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    const context = yield* freshOwnerContext(
      crypto,
      input,
      'commerce.customer-context.customer-group-definition-source.read',
      commerce,
      false,
      undefined,
      'commerce.customer-context.api.customer-group-definition-source',
    );
    const current = yield* executeCustomerGroupDefinitionSourceWithAuthorization(
      request,
      context.authorization,
      context.requestCorrelation,
      context.options,
    ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    const valid = Match.value(current).pipe(
      Match.tag(
        'CURRENT',
        (value) =>
          Schema.toEquivalence(CustomerGroupRefSchema)(value.group.groupRef, target) &&
          value.source.issuer === request.issuer &&
          value.source.namespace === request.namespace &&
          value.source.recordId === selector.source.sourceRecordId &&
          value.source.mappingRevision === request.mappingRevision &&
          value.source.route.id === request.route.id &&
          value.source.route.revision === request.route.revision,
      ),
      Match.orElse(() => false),
    );
    if (!valid) {
      return yield* symmyJobWorkerUnavailable();
    }
    return yield* Effect.void;
  },
);
const executeIntent = Effect.fn('SymmyPartyCommerceAdapters.execute')(
  function* executeIntent(
    crypto: SecureRandom.SecureRandom['Service'],
    operation: Operation,
    originalInput: SymmyEffectAdapterInput,
  ) {
    const input = yield* resolveDependencies(crypto, originalInput);
    if (!input.canExecuteNewEffects) {
      return yield* symmyJobWorkerUnavailable();
    }
    const normalizedIntent = yield* decodeIntent(input, operation);
    const unsupportedSelectedComplete =
      input.routeKey === 'customerGroupCustomersBatch' &&
      Match.value(normalizedIntent).pipe(
        Match.tag('CustomerGroupMembership', (value) => value.payload.operation === 'COMPLETE'),
        Match.orElse(() => false),
      );
    if (
      unsupportedSelectedComplete &&
      input.originalExecutorPrincipalId === undefined &&
      input.originalInvocationId === undefined &&
      input.originalRequestHash === undefined &&
      input.originalAuthContextRef === undefined &&
      input.originalOwnerReceipt === undefined
    ) {
      return yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)({
        owner: commerce,
        reason: 'missing_context',
        status: 'unsupported',
      }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    }
    // Every ERP assignment carries its group selector in Core's admission commitment. A separate
    // read can strand even the first delivery: Commerce owns that decision under the exact Action key.
    const erpAssignment = Match.value(normalizedIntent).pipe(
      Match.tag('CustomerGroupMembership', ({ payload }) => symmyMembershipCustomerSource(payload) !== undefined),
      Match.orElse(() => false),
    );
    if (!erpAssignment) {
      yield* currentMembershipDefinition(crypto, input, normalizedIntent);
    }
    // After pinning, only the guarded Commerce call can settle this exact request.
    // A separate negative customer read cannot say whether Commerce already committed it.
    if (
      input.originalRequestHash === undefined &&
      !(yield* currentMembershipCustomer(crypto, input, normalizedIntent))
    ) {
      return yield* outcome(input, 'denied');
    }
    yield* currentOrganizationIcoTarget(crypto, input, normalizedIntent);
    const selected = operationForIntent(normalizedIntent);
    const context = yield* freshOwnerContext(
      crypto,
      input,
      selected.declaration,
      selected.moduleId,
      true,
      normalizedIntent,
    );
    if (context.requestHash === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    const acknowledgedInput: SymmyEffectAdapterInput = {
      ...input,
      originalAuthContextRef: context.authContextRef,
      originalExecutorPrincipalId: context.executorPrincipalId,
      originalRequestHash: context.requestHash,
    };
    return yield* Match.value(normalizedIntent).pipe(
      Match.tags({
        AddPartyContactPoint: Effect.fn('SymmyPartyCommerceAdapters.AddPartyContactPoint')(function* invokeAddContact(
          intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddPartyContactPoint' }>,
        ) {
          const payload = yield* Schema.decodeUnknownEffect(AddContactPointPayloadSchema)(intent.payload);
          const result = yield* addContactPointWithAuthorization(payload, context.authorization, context.partyOptions);
          yield* saveOwnerReceipt(input, {
            _tag: 'PartyContactPointAdded',
            contactPointRef: result.contactPointRef,
            partyRef: result.partyRef,
            revision: result.revision,
          });
          return yield* contactOutcome(acknowledgedInput, result);
        }),
        AddPartyContactPointFromParty: () => Effect.fail(symmyJobWorkerUnavailable()),
        AddSavedAddress: Effect.fn('SymmyPartyCommerceAdapters.AddSavedAddress')(function* invokeAddSavedAddress(
          intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddSavedAddress' }>,
        ) {
          const payload = yield* Schema.decodeUnknownEffect(AddSavedAddressPayloadSchema)(intent.payload);
          const result = yield* executeAddSavedAddressWithAuthorization(
            payload,
            context.authorization,
            context.requestCorrelation,
            context.options,
          );
          return yield* outcome(input, 'outcome' in result ? changedStatus(result.outcome === 'ADDED') : 'denied');
        }),
        AddSavedCounterpartyAddressFromOwnerReceipts: () => Effect.fail(symmyJobWorkerUnavailable()),
        AddSavedCounterpartyAddressFromProfileEffect: () => Effect.fail(symmyJobWorkerUnavailable()),
        AddSavedRetailAddressFromOwnerReceipts: () => Effect.fail(symmyJobWorkerUnavailable()),
        AddSavedRetailAddressFromProfileEffect: () => Effect.fail(symmyJobWorkerUnavailable()),
        AssignCounterpartyPriceGroup: Effect.fn('SymmyPartyCommerceAdapters.AssignCounterpartyPriceGroup')(
          function* invokeCounterpartyPriceGroup(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AssignCounterpartyPriceGroup' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(AssignCounterpartyPriceGroupPayloadSchema)(
              intent.payload,
            );
            const result = yield* executeAssignCounterpartyPriceGroupWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            return yield* outcome(input, 'assignment' in result ? changedStatus(result.changed) : 'denied');
          },
        ),
        AssignCustomerPriceGroup: Effect.fn('SymmyPartyCommerceAdapters.AssignCustomerPriceGroup')(
          function* invokeCustomerPriceGroup(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AssignCustomerPriceGroup' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(AssignCustomerPriceGroupPayloadSchema)(intent.payload);
            const result = yield* executeAssignCustomerPriceGroupWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            return yield* outcome(input, 'assignment' in result ? changedStatus(result.changed) : 'denied');
          },
        ),
        CreateCounterpartyProfile: Effect.fn('SymmyPartyCommerceAdapters.CreateCounterpartyProfile')(
          function* invokeCreateCounterpartyProfile(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CreateCounterpartyProfile' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(CreateCounterpartyPurchasingProfilePayloadSchema)(
              intent.payload,
            );
            const result = yield* executeCreateCounterpartyPurchasingProfileWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            if ('profileRef' in result) {
              yield* saveOwnerReceipt(input, {
                _tag: 'CounterpartyProfileCreated',
                counterpartyRef: payload.subject.counterpartyRef,
                profileRef: result.profileRef,
              });
            }
            return yield* outcome(
              input,
              'outcome' in result ? changedStatus(result.outcome === 'PROFILE_CREATED') : 'denied',
            );
          },
        ),
        CreateCounterpartyProfileFromCounterparty: () => Effect.fail(symmyJobWorkerUnavailable()),
        CustomerGroupCreate: Effect.fn('SymmyPartyCommerceAdapters.CustomerGroupCreate')(
          function* invokeCustomerGroupCreate(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CustomerGroupCreate' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(CreateCustomerGroupPayloadSchema)(intent.payload);
            const result = yield* executeCreateCustomerGroupWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            return yield* outcome(input, 'group' in result ? changedStatus(result.created) : 'denied');
          },
        ),
        CustomerGroupMembership: Effect.fn('SymmyPartyCommerceAdapters.CustomerGroupMembership')(
          function* invokeCustomerGroupMembership(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CustomerGroupMembership' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(ApplyCustomerGroupMembershipSourcePayloadSchema)(
              intent.payload,
            );
            const result = yield* executeApplyCustomerGroupMembershipSourceWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            return yield* outcome(input, 'items' in result ? changedStatus(membershipChanged(result)) : 'denied');
          },
        ),
        CustomerGroupUpdate: Effect.fn('SymmyPartyCommerceAdapters.CustomerGroupUpdate')(
          function* invokeCustomerGroupUpdate(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CustomerGroupUpdate' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(UpdateCustomerGroupPayloadSchema)(intent.payload);
            const result = yield* executeUpdateCustomerGroupWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            return yield* outcome(input, 'group' in result ? changedStatus(result.changed) : 'denied');
          },
        ),
        CustomerProfileIco: Effect.fn('SymmyPartyCommerceAdapters.CustomerProfileIco')(
          function* invokeCustomerProfileIco(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CustomerProfileIco' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(ChangeCustomerProfileIcoPayloadSchema)(intent.payload);
            const result = yield* executeChangeCustomerProfileIcoWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            return yield* outcome(input, 'outcome' in result ? 'accepted_change' : 'denied');
          },
        ),
        EndPartyContactPoint: Effect.fn('SymmyPartyCommerceAdapters.EndPartyContactPoint')(function* invokeEndContact(
          intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'EndPartyContactPoint' }>,
        ) {
          const payload = yield* Schema.decodeUnknownEffect(EndContactPointPayloadSchema)(intent.payload);
          const result = yield* endContactPointWithAuthorization(payload, context.authorization, context.partyOptions);
          return yield* contactOutcome(acknowledgedInput, result);
        }),
        EnsureRetailProfile: Effect.fn('SymmyPartyCommerceAdapters.EnsureRetailProfile')(
          function* invokeEnsureRetailProfile(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'EnsureRetailProfile' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(EnsureRetailCustomerProfilePayloadSchema)(intent.payload);
            yield* traceProfileStage('native-call');
            const result = yield* executeEnsureRetailCustomerProfileWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            ).pipe(
              Effect.tapError((failure) =>
                traceProfileStage('native-client-failed', Schema.decodeUnknownOption(DiagnosticFailureSchema)(failure)),
              ),
            );
            yield* traceProfileStage('native-ack-decoded');
            if ('profileRef' in result) {
              yield* traceProfileStage('private-receipt-enter');
              yield* saveOwnerReceipt(input, {
                _tag: 'RetailProfileEnsured',
                partyRef: payload.subject.partyRef,
                profileRef: result.profileRef,
              }).pipe(
                Effect.tapError((failure) =>
                  traceProfileStage(
                    'private-receipt-failed',
                    Schema.decodeUnknownOption(DiagnosticFailureSchema)(failure),
                  ),
                ),
              );
              yield* traceProfileStage('private-receipt-recorded');
            }
            yield* traceProfileStage('safe-outcome-project');
            return yield* outcome(
              input,
              'outcome' in result ? changedStatus(result.outcome === 'PROFILE_CREATED') : 'denied',
            );
          },
        ),
        EnsureRetailProfileFromParty: () => Effect.fail(symmyJobWorkerUnavailable()),
        ImportBuyerVatStatus: Effect.fn('SymmyPartyCommerceAdapters.ImportBuyerVatStatus')(function* importBuyerVat(
          intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'ImportBuyerVatStatus' }>,
        ) {
          const payload = yield* Schema.decodeUnknownEffect(ImportBuyerVatStatusPayloadSchema)(intent.payload);
          const result = yield* executeImportBuyerVatStatusWithAuthorization(
            payload,
            context.authorization,
            context.requestCorrelation,
            context.options,
          );
          if (!Predicate.isTagged(result, 'RECORDED')) {
            return yield* outcome(input, 'denied');
          }
          if (
            result.sourceEffectSettlement.key !== input.effect.ref.effectId ||
            result.sourceEffectSettlement.changed !== result.created
          ) {
            return yield* symmyJobWorkerUnavailable();
          }
          return yield* outcome(input, changedStatus(result.created));
        }),
        ImportBuyerVatStatusFromCounterparty: () => Effect.fail(symmyJobWorkerUnavailable()),
        OnboardCounterpartyCustomer: Effect.fn('SymmyPartyCommerceAdapters.OnboardCounterpartyCustomer')(
          function* invokeOnboard(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'OnboardCounterpartyCustomer' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(CounterpartyCustomerOnboardPayloadSchema)(intent.payload);
            const result = yield* counterpartyCustomerOnboardWithAuthorization(
              payload,
              context.authorization,
              context.partyOptions,
            );
            yield* saveOwnerReceipt(input, {
              _tag: 'CounterpartyCustomerOnboarded',
              counterpartyRef: result.counterpartyRef,
              legalEntityRef: result.legalEntityRef,
              partyRef: result.partyRef,
              rolePeriodRef: result.rolePeriodRef,
            });
            return yield* outcome(input, changedStatus(result.counterpartyCreated || result.rolePeriodCreated));
          },
        ),
        OnboardCounterpartyCustomerFromParty: () => Effect.fail(symmyJobWorkerUnavailable()),
        OrganizationCustomerProfileIco: Effect.fn('SymmyPartyCommerceAdapters.OrganizationCustomerProfileIco')(
          function* invokeOrganizationIco(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'OrganizationCustomerProfileIco' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(ChangeOrganizationCustomerProfileIcoPayloadSchema)(
              intent.payload,
            );
            const result = yield* executeChangeOrganizationCustomerProfileIcoWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            const acknowledged = Schema.decodeUnknownOption(ChangeOrganizationCustomerProfileIcoResultSchema)(result);
            return yield* outcome(input, Option.isSome(acknowledged) ? 'accepted_change' : 'denied');
          },
        ),
        OrganizationCustomerProfileIcoFromProfileEffect: () => Effect.fail(symmyJobWorkerUnavailable()),
        PartyCorrect: Effect.fn('SymmyPartyCommerceAdapters.PartyCorrect')(function* invokePartyCorrect(
          intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'PartyCorrect' }>,
        ) {
          const payload = yield* Schema.decodeUnknownEffect(CorrectPartyFactPayloadSchema)(intent.payload);
          yield* correctPartyFactWithAuthorization(payload, context.authorization, context.partyOptions);
          return yield* outcome(input, 'accepted_change');
        }),
        PartyCreate: (intent) => sendPartyCreate(input, intent, context),
        PartyMatch: Effect.fn('SymmyPartyCommerceAdapters.PartyMatch')(function* invokePartyMatch(
          intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'PartyMatch' }>,
        ) {
          const payload = yield* Schema.decodeUnknownEffect(MatchPartyPayloadSchema)(intent.payload);
          const result = yield* matchPartyWithAuthorization(payload, context.authorization, context.partyOptions);
          yield* recordMatchedParty(input, result);
          return yield* outcome(input, matchedPartyStatus(result.outcome));
        }),
        PartyUpdate: Effect.fn('SymmyPartyCommerceAdapters.PartyUpdate')(function* invokePartyUpdate(
          intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'PartyUpdate' }>,
        ) {
          const payload = yield* Schema.decodeUnknownEffect(UpdatePartyPayloadSchema)(intent.payload);
          const result = yield* updatePartyWithAuthorization(payload, context.authorization, context.partyOptions);
          return yield* outcome(input, changedStatus(result.revision !== payload.expectedRevision));
        }),
        RemoveSavedAddress: Effect.fn('SymmyPartyCommerceAdapters.RemoveSavedAddress')(
          function* invokeRemoveSavedAddress(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'RemoveSavedAddress' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(RemoveSavedAddressPayloadSchema)(intent.payload);
            const result = yield* executeRemoveSavedAddressWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            return yield* outcome(input, 'outcome' in result ? changedStatus(result.outcome === 'REMOVED') : 'denied');
          },
        ),
        UpdateOrganizationNameFromParty: () => Effect.fail(symmyJobWorkerUnavailable()),
        UpdatePartyContactPoint: Effect.fn('SymmyPartyCommerceAdapters.UpdatePartyContactPoint')(
          function* invokeUpdateContact(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'UpdatePartyContactPoint' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(UpdateContactPointPayloadSchema)(intent.payload);
            const result = yield* updateContactPointWithAuthorization(
              payload,
              context.authorization,
              context.partyOptions,
            );
            return yield* contactOutcome(acknowledgedInput, result);
          },
        ),
        UpdateSavedAddress: Effect.fn('SymmyPartyCommerceAdapters.UpdateSavedAddress')(
          function* invokeUpdateSavedAddress(
            intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'UpdateSavedAddress' }>,
          ) {
            const payload = yield* Schema.decodeUnknownEffect(UpdateSavedAddressPayloadSchema)(intent.payload);
            const result = yield* executeUpdateSavedAddressWithAuthorization(
              payload,
              context.authorization,
              context.requestCorrelation,
              context.options,
            );
            return yield* outcome(input, 'outcome' in result ? changedStatus(result.outcome === 'UPDATED') : 'denied');
          },
        ),
      }),
      Match.exhaustive,
      Effect.flatMap((result) => captureAcknowledgedNativeInvocation(acknowledgedInput, result)),
    );
  },
  (effect, _crypto, _operation, input) =>
    effect.pipe(Effect.matchEffect({ onFailure: (error) => ownerFailure(input, error), onSuccess: Effect.succeed })),
);

const recoverGroup = Effect.fn('SymmyPartyCommerceAdapters.recoverGroup')(function* recoverGroup(
  crypto: SecureRandom.SecureRandom['Service'],
  input: CommittedOwnerInput,
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CustomerGroupCreate' | 'CustomerGroupUpdate' }>,
) {
  const { source } = intent.payload;
  if (source === undefined) {
    return unavailableRecovery;
  }
  const expectedOperation = 'groupRef' in intent.payload ? 'UPDATE' : 'CREATE';
  const request = yield* Schema.decodeUnknownEffect(CustomerGroupDefinitionSourceRequestSchema)({
    effectId: source.effectId,
    expectedIntent: intent.payload,
    expectedOperation,
    issuer: source.issuer,
    mappingRevision: source.mappingRevision,
    mode: 'RECEIPT',
    namespace: source.namespace,
    route: source.route,
  });
  const requestHash = yield* readRequestHash(CustomerGroupDefinitionSourceRequestSchema, request);
  const authorized = yield* freshRecoveryContext(
    crypto,
    input,
    'commerce.customer-context.customer-group-definition-source.read',
    commerce,
    'commerce.customer-context.api.customer-group-definition-source',
    requestHash,
  );
  if (Option.isNone(authorized)) {
    return unavailableRecovery;
  }
  const context = authorized.value;
  const receipt = yield* executeCustomerGroupDefinitionSourceWithAuthorization(
    request,
    context.authorization,
    context.requestCorrelation,
    context.options,
  );
  return yield* Match.value(receipt).pipe(
    Match.tag(
      'RECEIPT',
      Effect.fn('SymmyPartyCommerceAdapters.groupReceipt')(function* recoveredGroup(
        found: Extract<CustomerGroupDefinitionSourceResponse, { readonly _tag: 'RECEIPT' }>,
      ) {
        if (found.source.effectId !== input.effect.ref.effectId || found.operation !== expectedOperation) {
          return unavailableRecovery;
        }
        const changed = Match.value(found).pipe(
          Match.when({ operation: 'CREATE' }, (original) => original.created),
          Match.orElse((original) => original.changed),
        );
        return { outcome: yield* outcome(input, changedStatus(changed)), status: 'settled' as const };
      }),
    ),
    Match.orElse(() => Effect.succeed(unavailableRecovery)),
  );
});

const originalCommandHashMatches = Effect.fn('SymmyPartyCommerceAdapters.originalCommandHashMatches')(
  function* originalCommandHashMatches(input: SymmyEffectAdapterInput, intent: SymmyPartyCommerceIntent) {
    if (input.originalExecutorPrincipalId === undefined || input.originalRequestHash === undefined) {
      return false;
    }
    // Only the command whose request hash the original invocation was admitted under can be recovered.
    const originalScope: SymmyPartyCommerceRequestScope = {
      principalId: input.originalExecutorPrincipalId,
      tenantId: input.effect.ref.occurrence.record.route.tenantId,
    };
    const pinnedHash = yield* prepareSymmyPartyCommerceRequestHash(
      intent,
      input.legalEntityId === undefined ? originalScope : { ...originalScope, legalEntityId: input.legalEntityId },
    );
    return pinnedHash === input.originalRequestHash;
  },
);

const recoverMembership = Effect.fn('SymmyPartyCommerceAdapters.recoverMembership')(function* recoverMembership(
  crypto: SecureRandom.SecureRandom['Service'],
  input: CommittedOwnerInput,
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CustomerGroupMembership' }>,
) {
  const payload = yield* Schema.decodeUnknownEffect(ApplyCustomerGroupMembershipSourcePayloadSchema)(intent.payload);
  if (input.originalExecutorPrincipalId === undefined || input.originalRequestHash === undefined) {
    return unavailableRecovery;
  }
  if (!(yield* originalCommandHashMatches(input, intent))) {
    return unavailableRecovery;
  }
  const query = {
    effectId: payload.source.effectId,
    manager: payload.manager,
    profile: payload.profile,
    route: payload.route,
  };
  // The owner reads an organization's receipt under its business processing, never under a person's.
  const request = yield* Schema.decodeUnknownEffect(CustomerGroupMembershipSourceReceiptRequestSchema)(
    payload.processingKind === undefined ? query : { ...query, processingKind: payload.processingKind },
  );
  const requestHash = yield* readRequestHash(CustomerGroupMembershipSourceReceiptRequestSchema, request);
  const authorized = yield* freshRecoveryContext(
    crypto,
    input,
    'commerce.customer-context.customer-group-membership-source-receipt.read',
    commerce,
    'commerce.customer-context.api.customer-group-membership-source-receipt',
    requestHash,
  );
  if (Option.isNone(authorized)) {
    return unavailableRecovery;
  }
  const context = authorized.value;
  const receipt = yield* executeCustomerGroupMembershipSourceReceiptWithAuthorization(
    request,
    context.authorization,
    context.requestCorrelation,
    context.options,
  );
  // The receipt settles this effect only when it records the pinned command: its assertion, its order, its source
  // record and, for an assignment, exactly the group it names.
  const receiptGroups = receipt.items.map((item) => ('membership' in item ? item.membership.groupRef : item.groupRef));
  if (
    receipt.source.effectId !== payload.source.effectId ||
    receipt.source.assertionId !== payload.source.assertionId ||
    receipt.source.order !== payload.source.order ||
    receipt.source.sourceRecordId !== payload.source.sourceRecordId ||
    (payload.operation === 'ASSIGN' &&
      (receiptGroups.length !== 1 ||
        !receiptGroups.every((groupRef) => Schema.toEquivalence(CustomerGroupRefSchema)(groupRef, payload.groupRef))))
  ) {
    return unavailableRecovery;
  }
  return { outcome: yield* outcome(input, changedStatus(membershipChanged(receipt))), status: 'settled' as const };
});

const recoverOrganizationIco = Effect.fn('SymmyPartyCommerceAdapters.recoverOrganizationIco')(
  function* recoverOrganizationIco(
    crypto: SecureRandom.SecureRandom['Service'],
    input: CommittedOwnerInput,
    intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'OrganizationCustomerProfileIco' }>,
  ) {
    const payload = yield* Schema.decodeUnknownEffect(ChangeOrganizationCustomerProfileIcoPayloadSchema)(
      intent.payload,
    );
    const request = yield* Schema.decodeUnknownEffect(OrganizationCustomerProfileIcoRequestSchema)({
      actionInvocationId: input.committedInvocationId,
      profileRef: payload.profileRef,
    });
    const requestHash = yield* readRequestHash(OrganizationCustomerProfileIcoRequestSchema, request);
    const authorized = yield* freshRecoveryContext(
      crypto,
      input,
      'commerce.customer-context.organization-customer-profile-ico.read',
      commerce,
      'commerce.customer-context.api.organization-customer-profile-ico',
      requestHash,
    );
    if (Option.isNone(authorized)) {
      return unavailableRecovery;
    }
    const context = authorized.value;
    const response = yield* executeOrganizationCustomerProfileIcoWithAuthorization(
      request,
      context.authorization,
      context.requestCorrelation,
      context.options,
    );
    const found = Match.value(response).pipe(
      Match.tag('RECEIPT', (value) => Option.some(value.assertion)),
      Match.orElse(() => Option.none()),
    );
    if (Option.isNone(found)) {
      return unavailableRecovery;
    }
    const assertion = found.value;
    const ownerInvocation = Match.value(assertion.provenance.ownerReceiptRef).pipe(
      Match.when({ _tag: 'CORE_ACTION_INVOCATION' }, (value) => Option.some(value.actionInvocationId)),
      Match.orElse(() => Option.none<string>()),
    );
    if (
      Option.isNone(ownerInvocation) ||
      ownerInvocation.value !== input.committedInvocationId ||
      assertion.profileRef.resourceId !== payload.profileRef.resourceId ||
      assertion.profileRef.tenantId !== payload.profileRef.tenantId ||
      assertion.operation !== payload.operation ||
      assertion.revision !== payload.expectedRevision + 1 ||
      assertion.effectiveAt !== payload.effectiveAt
    ) {
      return unavailableRecovery;
    }
    const numeric = Match.value(payload).pipe(
      Match.when({ operation: 'END' }, () => assertion.normalizedValue === null),
      Match.orElse(
        (value) =>
          assertion.originalInput.kind === 'KNOWN' &&
          assertion.originalInput.digits === value.originalInput &&
          assertion.normalizedValue === normalizeOfficialIdentifier(value.identifier).normalizedValue,
      ),
    );
    if (!numeric) {
      return unavailableRecovery;
    }
    return { outcome: yield* outcome(input, 'accepted_change'), status: 'settled' as const };
  },
);
const sameIcoIntent = Schema.toEquivalence(ChangeCustomerProfileIcoPayloadSchema);
const recoverIco = Effect.fn('SymmyPartyCommerceAdapters.recoverIco')(function* recoverIco(
  crypto: SecureRandom.SecureRandom['Service'],
  input: CommittedOwnerInput,
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CustomerProfileIco' }>,
) {
  const payload = yield* Schema.decodeUnknownEffect(ChangeCustomerProfileIcoPayloadSchema)(intent.payload);
  const request = yield* Schema.decodeUnknownEffect(CustomerProfileIcoRequestSchema)({
    authorizationSubject: payload.authorizationSubject,
    effectId: payload.effectId,
    profileRef: payload.profileRef,
  });
  const requestHash = yield* readRequestHash(CustomerProfileIcoRequestSchema, request);
  const authorized = yield* freshRecoveryContext(
    crypto,
    input,
    'commerce.customer-context.customer-profile-ico.read',
    commerce,
    'commerce.customer-context.api.customer-profile-ico',
    requestHash,
  );
  if (Option.isNone(authorized)) {
    return unavailableRecovery;
  }
  const context = authorized.value;
  const receipt = yield* executeCustomerProfileIcoWithAuthorization(
    request,
    context.authorization,
    context.requestCorrelation,
    context.options,
  );
  return yield* Match.value(receipt).pipe(
    Match.tag(
      'RECEIPT',
      Effect.fn('SymmyPartyCommerceAdapters.icoReceipt')(function* recoveredIco(
        found: Extract<typeof CustomerProfileIcoResponseSchema.Type, { readonly _tag: 'RECEIPT' }>,
      ) {
        const { assertion } = found;
        if (assertion.effectId !== payload.effectId || assertion.operation !== payload.operation) {
          return unavailableRecovery;
        }
        const restored = {
          ...payload,
          effectiveAt: assertion.effectiveAt,
          expectedRevision: assertion.revision - 1,
          operation: assertion.operation,
          provenance: assertion.provenance,
          reason: assertion.reason,
        };
        if (restored.operation !== 'END' && 'originalInput' in restored) {
          restored.originalInput = assertion.originalInput ?? '';
        }
        const recoveredPayload = yield* Schema.decodeUnknownEffect(ChangeCustomerProfileIcoPayloadSchema)(restored);
        if (!sameIcoIntent(payload, recoveredPayload)) {
          return unavailableRecovery;
        }
        return { outcome: yield* outcome(input, 'accepted_change'), status: 'settled' as const };
      }),
    ),
    Match.orElse(() => Effect.succeed(unavailableRecovery)),
  );
});

const profilePayloadSchema = Schema.Union([
  EnsureRetailCustomerProfilePayloadSchema,
  CreateCounterpartyPurchasingProfilePayloadSchema,
]);
const sameProfileIntent = Schema.toEquivalence(profilePayloadSchema);
const recoverProfileMode = Effect.fn('SymmyPartyCommerceAdapters.recoverProfileMode')(function* recoverProfileMode(
  crypto: SecureRandom.SecureRandom['Service'],
  input: CommittedOwnerInput,
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'EnsureRetailProfile' | 'CreateCounterpartyProfile' }>,
  mode: 'RECEIPT' | 'MINIMAL_RECEIPT' | 'ORG_RECEIPT',
) {
  const expected = yield* Schema.decodeUnknownEffect(profilePayloadSchema)(intent.payload);
  const { source } = expected;
  if (source === undefined) {
    return unavailableRecovery;
  }
  const request = yield* Schema.decodeUnknownEffect(CustomerProfileSourceRequestSchema)({
    effectId: source.effectId,
    issuer: source.issuer,
    mappingRevision: source.mappingRevision,
    mode,
    namespace: source.namespace,
    recordType: source.recordType,
    route: source.route,
  });
  const requestHash = yield* readRequestHash(CustomerProfileSourceRequestSchema, request);
  const authorized = yield* freshRecoveryContext(
    crypto,
    input,
    customerProfileSourceDeclaration,
    commerce,
    customerProfileSourceRead,
    requestHash,
  );
  if (Option.isNone(authorized)) {
    return unavailableRecovery;
  }
  const context = authorized.value;
  const result = yield* executeCustomerProfileSourceWithAuthorization(
    request,
    context.authorization,
    context.requestCorrelation,
    context.options,
  );
  const matchesInvocation = Match.value(result).pipe(
    Match.tag(mode, ({ receipt }) => receipt.actionInvocationId === context.originalActionInvocationId),
    Match.orElse(() => false),
  );
  if (!matchesInvocation) {
    return unavailableRecovery;
  }
  if (mode === 'ORG_RECEIPT') {
    return yield* Match.value(result).pipe(
      Match.tag(
        'ORG_RECEIPT',
        Effect.fn('SymmyPartyCommerceAdapters.organizationProfileReceipt')(function* organizationProfileReceipt(found: {
          readonly _tag: 'ORG_RECEIPT';
          readonly receipt: typeof OrganizationProfileSourceReceiptSchema.Type;
        }) {
          const target = Match.value(intent).pipe(
            Match.tag('CreateCounterpartyProfile', (value) => Option.some(value.payload.subject)),
            Match.orElse(() => Option.none()),
          );
          if (Option.isNone(target)) {
            return unavailableRecovery;
          }
          const projected = yield* Schema.decodeUnknownEffect(OrganizationProfileSourceReceiptSchema.fields.intent)({
            effectiveAt: expected.effectiveAt,
            partySourceReference: expected.partySourceReference,
            source: expected.source,
            subject: { counterpartyRef: target.value.counterpartyRef, kind: 'COUNTERPARTY' },
            trigger: expected.trigger,
          });
          if (
            !Schema.toEquivalence(OrganizationProfileSourceReceiptSchema.fields.intent)(projected, found.receipt.intent)
          ) {
            return unavailableRecovery;
          }
          yield* saveOwnerReceipt(input, {
            _tag: 'CounterpartyProfileCreated',
            actionInvocationId: found.receipt.actionInvocationId,
            counterpartyRef: found.receipt.intent.subject.counterpartyRef,
            profileRef: found.receipt.result.profileRef,
          });
          return {
            outcome: yield* outcome(input, changedStatus(found.receipt.result.outcome === 'PROFILE_CREATED')),
            status: 'settled' as const,
          };
        }),
      ),
      Match.orElse(() => Effect.succeed(unavailableRecovery)),
    );
  }
  return yield* Match.value(result).pipe(
    Match.tag(
      'RECEIPT',
      'MINIMAL_RECEIPT',
      Effect.fn('SymmyPartyCommerceAdapters.profileReceipt')(function* recoveredProfile(
        found: Extract<CustomerProfileSourceResponse, { readonly _tag: 'RECEIPT' | 'MINIMAL_RECEIPT' }>,
      ) {
        if (
          found.receipt.actorPrincipalId !== input.originalExecutorPrincipalId ||
          !sameProfileIntent(expected, found.receipt.intent)
        ) {
          return unavailableRecovery;
        }
        yield* Match.value(found.receipt).pipe(
          Match.when({ profileKind: 'RETAIL' }, (original) =>
            saveOwnerReceipt(input, {
              _tag: 'RetailProfileEnsured',
              actionInvocationId: original.actionInvocationId,
              partyRef: original.intent.subject.partyRef,
              profileRef: original.result.profileRef,
            }),
          ),
          Match.orElse((original) =>
            saveOwnerReceipt(input, {
              _tag: 'CounterpartyProfileCreated',
              actionInvocationId: original.actionInvocationId,
              counterpartyRef: original.intent.subject.counterpartyRef,
              profileRef: original.result.profileRef,
            }),
          ),
        );
        return {
          outcome: yield* outcome(input, changedStatus(found.receipt.result.outcome === 'PROFILE_CREATED')),
          status: 'settled' as const,
        };
      }),
    ),
    Match.orElse(() => Effect.succeed(unavailableRecovery)),
  );
});

const recoverProfile = Effect.fn('SymmyPartyCommerceAdapters.recoverProfile')(function* recoverProfile(
  crypto: SecureRandom.SecureRandom['Service'],
  input: CommittedOwnerInput,
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'EnsureRetailProfile' | 'CreateCounterpartyProfile' }>,
) {
  const organization = Match.value(intent).pipe(
    Match.tag('CreateCounterpartyProfile', (value) => value.payload.sourceOrganizationWitness !== undefined),
    Match.orElse(() => false),
  );
  if (organization) {
    return yield* recoverProfileMode(crypto, input, intent, 'ORG_RECEIPT');
  }
  return yield* recoverProfileMode(crypto, input, intent, 'RECEIPT').pipe(
    Effect.catchTag('CustomerProfileSourceForbiddenProblem', (cause) =>
      Match.value(intent).pipe(
        Match.tag('EnsureRetailProfile', (selected) => recoverProfileMode(crypto, input, selected, 'MINIMAL_RECEIPT')),
        Match.orElse(() => Effect.fail(cause)),
      ),
    ),
  );
});

const recoverAssignment = Effect.fn('SymmyPartyCommerceAdapters.recoverAssignment')(function* recoverAssignment(
  crypto: SecureRandom.SecureRandom['Service'],
  input: CommittedOwnerInput,
  intent: Extract<
    SymmyPartyCommerceIntent,
    { readonly _tag: 'AssignCustomerPriceGroup' | 'AssignCounterpartyPriceGroup' }
  >,
) {
  // The receiving owner derives current recovery Privacy from its immutable original source.
  const originalCommand = Match.value(intent).pipe(
    Match.tag('AssignCustomerPriceGroup', (selected) => ({ _tag: 'RETAIL' as const, payload: selected.payload })),
    Match.tag('AssignCounterpartyPriceGroup', (selected) => ({
      _tag: 'COUNTERPARTY' as const,
      payload: selected.payload,
    })),
    Match.exhaustive,
  );
  const request = yield* Schema.decodeUnknownEffect(CustomerPriceGroupAssignmentReceiptRequestSchema)({
    actionInvocationId: input.committedInvocationId,
    authorizationSubject: intent.authorizationSubject,
    originalCommand,
    profile: intent.payload.profile,
  });
  const requestHash = yield* readRequestHash(CustomerPriceGroupAssignmentReceiptRequestSchema, request);
  const authorized = yield* freshRecoveryContext(
    crypto,
    input,
    'commerce.customer-context.customer-price-group-assignment-receipt.read',
    commerce,
    'commerce.customer-context.api.customer-price-group-assignment-receipt',
    requestHash,
  );
  if (Option.isNone(authorized)) {
    return unavailableRecovery;
  }
  const context = authorized.value;
  const result = yield* executeCustomerPriceGroupAssignmentReceiptWithAuthorization(
    request,
    context.authorization,
    context.requestCorrelation,
    context.options,
  );
  return yield* Match.value(result).pipe(
    Match.tag(
      'COMMITTED',
      Effect.fn('SymmyPartyCommerceAdapters.assignmentReceipt')(function* recoveredAssignment(
        found: Extract<CustomerPriceGroupAssignmentReceiptResponse, { readonly _tag: 'COMMITTED' }>,
      ) {
        if (found.receipt.actionInvocationId !== input.committedInvocationId) {
          return unavailableRecovery;
        }
        return { outcome: yield* outcome(input, changedStatus(found.receipt.changed)), status: 'settled' as const };
      }),
    ),
    Match.tag('INDETERMINATE', () => Effect.succeed(unavailableRecovery)),
    Match.exhaustive,
  );
});

const recoverSavedAddress = Effect.fn('SymmyPartyCommerceAdapters.recoverSavedAddress')(function* recoverSavedAddress(
  crypto: SecureRandom.SecureRandom['Service'],
  input: CommittedOwnerInput,
  intent: Extract<
    SymmyPartyCommerceIntent,
    { readonly _tag: 'AddSavedAddress' | 'UpdateSavedAddress' | 'RemoveSavedAddress' }
  >,
) {
  const { profile, source } = intent.payload;
  if (source === undefined || input.originalRequestHash === undefined) {
    return unavailableRecovery;
  }
  const request = yield* Schema.decodeUnknownEffect(SavedAddressSourceReceiptRequestSchema)({
    actionInvocationId: input.committedInvocationId,
    actionKey: input.effect.ref.operation.entrypointKey,
    mode: 'RECEIPT',
    profile,
    requestHash: input.originalRequestHash,
    source,
  });
  const hash = yield* readRequestHash(SavedAddressSourceReceiptRequestSchema, request);
  const authorized = yield* freshRecoveryContext(
    crypto,
    input,
    'commerce.customer-context.saved-address-source-receipt.read',
    commerce,
    'commerce.customer-context.api.saved-address-source-receipt',
    hash,
  );
  if (Option.isNone(authorized)) {
    return unavailableRecovery;
  }
  const context = authorized.value;
  const result = yield* executeSavedAddressSourceReceiptWithAuthorization(
    request,
    context.authorization,
    context.requestCorrelation,
    context.options,
  );
  return yield* Match.value(result).pipe(
    Match.tag(
      'RECEIPT',
      Effect.fn('SymmyPartyCommerceAdapters.savedAddressReceipt')(function* recoveredSavedAddress(
        found: Extract<SavedAddressSourceReceiptResponse, { readonly _tag: 'RECEIPT' }>,
      ) {
        const expectedOperation = Match.value(intent).pipe(
          Match.tags({
            AddSavedAddress: () => 'ADD',
            RemoveSavedAddress: () => 'REMOVE',
            UpdateSavedAddress: () => 'UPDATE',
          }),
          Match.exhaustive,
        );
        const originalProfile = yield* Schema.decodeUnknownEffect(AddSavedAddressPayloadSchema.fields.profile)(
          intent.payload.profile,
        );
        if (
          found.receipt.actionInvocationId !== input.committedInvocationId ||
          found.receipt.requestHash !== input.originalRequestHash ||
          found.receipt.operation !== expectedOperation ||
          !Schema.toEquivalence(AddSavedAddressPayloadSchema.fields.profile)(found.receipt.profile, originalProfile) ||
          ('savedAddressRef' in intent.payload &&
            (found.receipt.savedAddressRef.resourceId !== intent.payload.savedAddressRef.resourceId ||
              found.receipt.savedAddressRef.tenantId !== intent.payload.savedAddressRef.tenantId))
        ) {
          return unavailableRecovery;
        }
        const changed = Schema.is(Schema.Literals(['ADDED', 'UPDATED', 'REMOVED']))(found.receipt.outcome);
        return { outcome: yield* outcome(input, changedStatus(changed)), status: 'settled' as const };
      }),
    ),
    Match.orElse(() => Effect.succeed(unavailableRecovery)),
  );
});

const recoverIntent = Effect.fn('SymmyPartyCommerceAdapters.recover')(function* recoverIntent(
  crypto: SecureRandom.SecureRandom['Service'],
  operation: Operation,
  input: CommittedOwnerInput,
) {
  const normalizedIntent = yield* decodeIntent(input, operation);
  return yield* Match.value(normalizedIntent).pipe(
    Match.tags({
      AddPartyContactPoint: (selected) => recoverParty(crypto, input, 'ADD_CONTACT_POINT', selected),
      AddPartyContactPointFromParty: () => Effect.succeed(unavailableRecovery),
      AddSavedAddress: (selected) => recoverSavedAddress(crypto, input, selected),
      AddSavedCounterpartyAddressFromOwnerReceipts: () => Effect.succeed(unavailableRecovery),
      AddSavedCounterpartyAddressFromProfileEffect: () => Effect.succeed(unavailableRecovery),
      AddSavedRetailAddressFromOwnerReceipts: () => Effect.succeed(unavailableRecovery),
      AddSavedRetailAddressFromProfileEffect: () => Effect.succeed(unavailableRecovery),
      AssignCounterpartyPriceGroup: (selected) => recoverAssignment(crypto, input, selected),
      AssignCustomerPriceGroup: (selected) => recoverAssignment(crypto, input, selected),
      CreateCounterpartyProfile: (selected) => recoverProfile(crypto, input, selected),
      CreateCounterpartyProfileFromCounterparty: () => Effect.succeed(unavailableRecovery),
      CustomerGroupCreate: (selected) => recoverGroup(crypto, input, selected),
      CustomerGroupMembership: (selected) => recoverMembership(crypto, input, selected),
      CustomerGroupUpdate: (selected) => recoverGroup(crypto, input, selected),
      CustomerProfileIco: (selected) => recoverIco(crypto, input, selected),
      EndPartyContactPoint: (selected) => recoverParty(crypto, input, 'END_CONTACT_POINT', selected),
      EnsureRetailProfile: (selected) => recoverProfile(crypto, input, selected),
      EnsureRetailProfileFromParty: () => Effect.succeed(unavailableRecovery),
      ImportBuyerVatStatus: () => Effect.succeed(unavailableRecovery),
      ImportBuyerVatStatusFromCounterparty: () => Effect.succeed(unavailableRecovery),
      OnboardCounterpartyCustomer: (selected) => recoverParty(crypto, input, 'ONBOARD_COUNTERPARTY_CUSTOMER', selected),
      OnboardCounterpartyCustomerFromParty: () => Effect.succeed(unavailableRecovery),
      OrganizationCustomerProfileIco: (selected) => recoverOrganizationIco(crypto, input, selected),
      OrganizationCustomerProfileIcoFromProfileEffect: () => Effect.succeed(unavailableRecovery),
      PartyCorrect: (selected) => recoverParty(crypto, input, 'CORRECTION', selected),
      PartyCreate: (selected) => replayCommittedPartyCreate(crypto, input, selected),
      PartyMatch: (selected) => recoverParty(crypto, input, 'MATCH', selected),
      PartyUpdate: (selected) => recoverParty(crypto, input, 'UPDATE', selected),
      RemoveSavedAddress: (selected) => recoverSavedAddress(crypto, input, selected),
      UpdateOrganizationNameFromParty: () => Effect.succeed(unavailableRecovery),
      UpdatePartyContactPoint: (selected) => recoverParty(crypto, input, 'UPDATE_CONTACT_POINT', selected),
      UpdateSavedAddress: (selected) => recoverSavedAddress(crypto, input, selected),
    }),
    Match.exhaustive,
  );
}, Effect.mapError(symmyJobWorkerUnavailable));

const originalErpMembership = Effect.fn('SymmyPartyCommerceAdapters.originalErpMembership')(
  function* originalErpMembership(input: SymmyEffectAdapterInput, operation: Operation) {
    if (input.context === undefined || operation.tag !== 'CustomerGroupMembership') {
      return Option.none();
    }
    const intent = yield* decodeIntent(input, operation);
    return Match.value(intent).pipe(
      Match.tag('CustomerGroupMembership', (membership) =>
        symmyMembershipCustomerSource(membership.payload) === undefined ? Option.none() : Option.some(membership),
      ),
      Match.orElse(() => Option.none()),
    );
  },
);

const recoverWithOriginalCommand = Effect.fn('SymmyPartyCommerceAdapters.recoverOriginalCommand')(
  function* recoverWithOriginalCommand(
    crypto: SecureRandom.SecureRandom['Service'],
    operation: Operation,
    originalInput: SymmyEffectAdapterInput,
  ) {
    const erp = yield* originalErpMembership(originalInput, operation);
    if (
      Option.isSome(erp) &&
      originalInput.originalRequestHash !== undefined &&
      !(yield* originalCommandHashMatches(originalInput, erp.value))
    ) {
      return unavailableRecovery;
    }
    if (operation === buyerVatOperation && originalInput.originalRequestHash !== undefined) {
      const intent = yield* decodeIntent(originalInput, operation);
      if (!(yield* originalCommandHashMatches(originalInput, intent))) {
        return unavailableRecovery;
      }
    }
    // Only an exact terminal rejection can settle a lost create-party acknowledgement without a receipt.
    const partyCreate = operation.tag === 'PartyCreate' && originalInput.context !== undefined;
    const fenced = Option.isSome(erp) || operation === buyerVatOperation;
    const original = yield* readOriginalOwnerAttempt(
      originalInput,
      partyCreate || fenced
        ? { outcome: yield* outcome(originalInput, 'denied'), when: partyCreate ? 'rejected' : 'fenced' }
        : undefined,
    );
    if (partyCreate && original.status === 'settled') {
      const intent = yield* decodeIntent(originalInput, operation);
      return (yield* originalCommandHashMatches(originalInput, intent)) ? original : unavailableRecovery;
    }
    if (original.status !== 'committed') {
      return original;
    }
    const input = yield* resolveDependencies(crypto, originalInput).pipe(
      Effect.catchTag('SymmyOwnerAnswerSettles', symmyJobWorkerUnavailable),
    );
    if (input.originalInvocationId === undefined) {
      yield* input.recordInvocationId(original.invocationId);
    }
    if (fenced) {
      // A committed owner reply is immutable; ordinary receipt access can be revoked independently.
      const terminal = original.sourceEffectOutcome;
      if (terminal === undefined) {
        return unavailableRecovery;
      }
      return {
        outcome: yield* outcome(input, terminal === 'rejected' ? 'denied' : changedStatus(terminal === 'changed')),
        status: 'settled' as const,
      };
    }
    return yield* recoverIntent(crypto, operation, {
      ...input,
      committedInvocationId: original.invocationId,
      originalInvocationId: original.invocationId,
    });
  },
);

const isBulkCallRefused = Schema.is(Schema.Struct({ status: Schema.Literals([401, 403]) }));
const isReplyLost = Schema.is(Schema.Struct({ code: Schema.Literal('action_already_committed') }));
/**
 * How a bulk call failed as a whole. A refusal of the call itself denies its effects, as the same refusal denies a
 * single call. Every other failure, a conflict over the key included, says nothing of the effects and stays open.
 */
const bulkCallFailure = (cause: unknown): Effect.Effect<SymmyBulkOwnerReply, SymmyJobWorkerError> => {
  if (isReplyLost(cause)) {
    return Effect.succeed({ status: 'reply_lost' });
  }
  return isBulkCallRefused(cause) || ownerRefused(cause)
    ? Effect.succeed({ status: 'refused' })
    : Effect.fail(symmyJobWorkerUnavailable(cause));
};

/** One owner answer as the settled effect the single call would have ended as. */
const bulkAnswerOf = Effect.fn('SymmyPartyCommerceAdapters.bulkAnswer')(function* bulkAnswerOf(
  effect: typeof SymmyPinnedEffectSchema.Type,
  answer: SymmyBulkOwnerItemAnswer | undefined,
): Effect.fn.Return<SymmyBulkOwnerAnswer, SymmyJobWorkerError> {
  const { effectId } = effect.ref;
  if (answer === undefined || answer.itemKey !== effectId) {
    return yield* symmyJobWorkerUnavailable();
  }
  if (answer.status === 'unavailable') {
    return { effectId, status: 'unavailable' };
  }
  const receipt = yield* answer.receipt.pipe(
    Option.map((value) => Schema.decodeUnknownEffect(SymmyPartyCommerceOwnerReceiptSchema)(value)),
    Effect.transposeOption,
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  if (
    Option.isSome(receipt) &&
    !ownerReceiptMatchesTenant(receipt.value, effect.ref.occurrence.record.route.tenantId)
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  return {
    completed: answer.completed,
    effectId,
    outcome: yield* outcome({ effect }, answer.settledAs, answer.refusalCode),
    receipt,
    status: 'settled',
  };
});

const sendBulkCall = Effect.fn('SymmyPartyCommerceAdapters.sendBulkCall')(function* sendBulkCall(
  crypto: SecureRandom.SecureRandom['Service'],
  bulk: SymmyBulkOwnerOperation,
  input: SymmyBulkOwnerCallInput,
): Effect.fn.Return<SymmyBulkOwnerReply, SymmyJobWorkerError> {
  const { context, effects, idempotencyKey, legalEntityId, original } = input;
  const items = symmyBulkOwnerItems(bulk, effects);
  if (Option.isNone(items)) {
    return yield* symmyJobWorkerUnavailable();
  }
  const { granted, machineContext, requestCorrelation } = yield* delegatedOwnerContext(
    crypto,
    legalEntityId === undefined ? { context } : { context, legalEntityId },
    { declarationKey: bulk.declarationKey, entrypointKey: bulk.actionKey, moduleId: bulk.moduleId },
    original?.executorPrincipalId,
  );
  const { authContextRef, principalId } = machineContext;
  const principal = { principalId, tenantId: context.tenantId };
  const requestHash = Option.getOrUndefined(
    yield* symmyBulkOwnerRequestHash(
      bulk,
      items.value,
      legalEntityId === undefined ? principal : { ...principal, legalEntityId },
    ),
  );
  if (
    requestHash === undefined ||
    (original !== undefined &&
      (original.requestHash !== requestHash ||
        original.authContextRef !== authContextRef ||
        original.executorPrincipalId !== principalId))
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  yield* input.recordOwnerRequest({ authContextRef, executorPrincipalId: principalId, requestHash });
  const sent = yield* Effect.result(
    sendSymmyBulkOwnerCall(bulk, items.value, {
      authorization: Redacted.make(granted.authorization),
      baseUrl: granted.apiBaseUrl,
      compositionRevision: granted.compositionRevision,
      idempotencyKey,
      requestCorrelation,
    }),
  );
  if (Result.isFailure(sent)) {
    return yield* bulkCallFailure(sent.failure);
  }
  const answers = sent.success;
  if (Option.isNone(answers)) {
    return { status: 'refused' };
  }
  if (answers.value.length !== effects.length) {
    return yield* symmyJobWorkerUnavailable();
  }
  return {
    answers: yield* Effect.forEach(effects, (effect, index) => bulkAnswerOf(effect, answers.value[index]), {
      concurrency: 1,
    }),
    status: 'answered',
  };
});

const makeBulkAdapter = (
  crypto: SecureRandom.SecureRandom['Service'],
  { bulk, operation }: { readonly bulk: SymmyBulkOwnerOperation; readonly operation: Operation },
): SymmyBulkEffectAdapter => ({
  actionKey: bulk.actionKey,
  call: (claimed) => symmyBulkOwnerCall(bulk, claimed).pipe(Effect.mapError(symmyJobWorkerUnavailable)),
  itemLimit: BULK_OWNER_ACTION_ITEM_LIMIT,
  resolve: Effect.fn('SymmyPartyCommerceAdapters.resolveBulkItem')(function* resolveBulkItem(input) {
    const resolved = yield* resolveDependencies(crypto, input).pipe(
      Effect.catchTag('SymmyOwnerAnswerSettles', symmyJobWorkerUnavailable),
    );
    yield* decodeIntent(resolved, operation);
    return resolved.effect;
  }),
  send: (input) => sendBulkCall(crypto, bulk, input),
});

export const makeSymmyPartyCommerceAdapters = Effect.gen(function* partyCommerceAdapters() {
  const crypto = yield* SecureRandom.SecureRandom;
  return operations.map((operation): SymmyEffectAdapter => {
    const bulk = symmyBulkOwnerOperationOf(operation.entrypointKey);
    const adapter: SymmyEffectAdapter = {
      execute: Effect.fn('SymmyPartyCommerceAdapters.executePinned')(function* executePinned(input) {
        const answer = yield* executeIntent(crypto, operation, input);
        if (
          input.originalRequestHash === undefined ||
          answer.status === 'accepted_change' ||
          answer.status === 'accepted_no_change' ||
          (operation !== buyerVatOperation && Option.isNone(yield* originalErpMembership(input, operation)))
        ) {
          return answer;
        }
        // A refusal on this retry does not tell us what the already-sent request did. Only its exact
        // terminal invocation may release the ledger; a still-open or missing invocation stays pending.
        const original = yield* recoverWithOriginalCommand(crypto, operation, input);
        return original.status === 'settled' ? original.outcome : yield* symmyJobWorkerUnavailable();
      }),
      operation: { entrypointKey: operation.entrypointKey, moduleId: operation.moduleId, schemaVersion: '1' },
      recover: (input) => recoverWithOriginalCommand(crypto, operation, input),
    };
    return bulk === undefined ? adapter : { ...adapter, bulk: makeBulkAdapter(crypto, { bulk, operation }) };
  });
});

export class SymmyPartyCommerceAdapters extends Context.Service<
  SymmyPartyCommerceAdapters,
  {
    readonly adapters: readonly SymmyEffectAdapter[];
  }
>()('@app/symmy-integration/services/symmy-party-commerce-adapters/SymmyPartyCommerceAdapters') {}
export const SymmyPartyCommerceAdaptersLive = Layer.effect(
  SymmyPartyCommerceAdapters,
  makeSymmyPartyCommerceAdapters.pipe(Effect.map((adapters) => ({ adapters }))),
);
