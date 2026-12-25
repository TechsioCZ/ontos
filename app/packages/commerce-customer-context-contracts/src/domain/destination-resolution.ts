import { Schema } from 'effect';
import { PostalAddressSchema } from './saved-address-fields.ts';
import { SavedAddressViewRefSchema as SavedAddressRefSchema } from './customer-profile-ref.ts';
import { ProfileInstantSchema } from './profile-fields.ts';
import type { CurrentPurchaseResolutionContext, PurchaseResolutionSubject } from './address-resolution.ts';
import {
  StableTextSchema,
  PositiveRevisionSchema,
  CurrentPurchaseResolutionContextSchema,
  PurchaseResolutionContextClaimSchema,
  PurchaseResolutionSubjectSchema,
  ResolvedSavedAddressSourceSchema,
  ResolutionDecisionEvidenceSchema,
  ResolutionModuleIdSchema,
  ResolutionResourceIdSchema,
  ResolutionSourceRevisionVectorSchema,
  ResolutionTenantIdSchema,
} from './address-resolution.ts';

const PositiveQuantitySchema = Schema.String.check(Schema.isPattern(/^(?:0*[1-9]\d*(?:\.\d+)?|0\.0*[1-9]\d*)$/u));

const OwnerResourceRefSchema = Schema.Struct({
  moduleId: ResolutionModuleIdSchema,
  resourceId: ResolutionResourceIdSchema,
  resourceType: StableTextSchema,
  tenantId: ResolutionTenantIdSchema,
});

const PickupDestinationRefSchema = Schema.Struct({
  moduleId: ResolutionModuleIdSchema,
  resourceId: ResolutionResourceIdSchema,
  resourceType: Schema.Literal('fulfillment.pickup-destination'),
  tenantId: ResolutionTenantIdSchema,
});
export type PickupDestinationRef = typeof PickupDestinationRefSchema.Type;

const PickupDestinationSnapshotSchema = Schema.Struct({
  displayName: StableTextSchema,
  ownerRevision: StableTextSchema,
  pickupDestinationRef: PickupDestinationRefSchema,
  postalAddress: PostalAddressSchema,
  safeProviderCorrelation: StableTextSchema,
  validFrom: ProfileInstantSchema,
  validUntil: ProfileInstantSchema,
});
export type PickupDestinationSnapshot = typeof PickupDestinationSnapshotSchema.Type;

const DeliveryProductQuantitySchema = Schema.Struct({
  configurationRevision: StableTextSchema,
  productRef: OwnerResourceRefSchema,
  quantity: PositiveQuantitySchema,
  unitOfMeasure: StableTextSchema,
});

const CurrentDeliveryProposalSchema = Schema.Struct({
  carrierRef: Schema.optional(OwnerResourceRefSchema),
  deliveryChargeRevision: Schema.optional(StableTextSchema),
  deliveryMethodRef: Schema.optional(OwnerResourceRefSchema),
  productQuantities: Schema.Array(DeliveryProductQuantitySchema).check(Schema.isMinLength(1)),
  proposalRevision: PositiveRevisionSchema,
});
export type CurrentDeliveryProposal = typeof CurrentDeliveryProposalSchema.Type;

const DeliveryDestinationChoiceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('SAVED_ADDRESS'), savedAddressRef: SavedAddressRefSchema }),
  Schema.Struct({
    choiceEvidenceRef: StableTextSchema,
    kind: Schema.Literal('ONE_TIME'),
    postalAddress: PostalAddressSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal('PICKUP'),
    pickupDestinationRef: PickupDestinationRefSchema,
  }),
]);
type DeliveryDestinationChoice = typeof DeliveryDestinationChoiceSchema.Type;

const choiceTenantId = (choice: DeliveryDestinationChoice | undefined, fallback: string) => {
  if (choice?.kind === 'SAVED_ADDRESS') {
    return choice.savedAddressRef.tenantId;
  }
  if (choice?.kind === 'PICKUP') {
    return choice.pickupDestinationRef.tenantId;
  }
  return fallback;
};

export const DeliveryDestinationResolutionRequestSchema = Schema.Struct({
  explicitChoice: Schema.optional(DeliveryDestinationChoiceSchema),
  purchasingContext: PurchaseResolutionContextClaimSchema,
  subject: PurchaseResolutionSubjectSchema,
}).check(
  Schema.makeFilter(({ explicitChoice, purchasingContext, subject }) => {
    const { tenantId } = purchasingContext;
    const subjectMatches = subject.kind === 'GUEST' || subject.profile.profileRef.tenantId === tenantId;
    const choiceMatches =
      choiceTenantId(explicitChoice, tenantId) === tenantId &&
      (explicitChoice?.kind !== 'SAVED_ADDRESS' || subject.kind === 'PROFILE');
    return subjectMatches && choiceMatches
      ? undefined
      : 'The Delivery Destination subject and every nested reference must share one Tenant; Guests cannot select saved addresses';
  }),
);
export type DeliveryDestinationResolutionRequest = typeof DeliveryDestinationResolutionRequestSchema.Type;

export const DeliveryPostalSourceSchema = Schema.Union([
  ResolvedSavedAddressSourceSchema,
  Schema.Struct({ choiceEvidenceRef: StableTextSchema, kind: Schema.Literal('ONE_TIME') }),
  Schema.Struct({
    kind: Schema.Literal('POLICY'),
    policyDecision: ResolutionDecisionEvidenceSchema,
  }),
]);

const AcceptedDeliveryDestinationSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('POSTAL'),
    postalAddress: PostalAddressSchema,
    source: DeliveryPostalSourceSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal('PICKUP'),
    pickup: PickupDestinationSnapshotSchema,
  }),
]);
export type AcceptedDeliveryDestination = typeof AcceptedDeliveryDestinationSchema.Type;

const deliveryDestinationMatchesTenant = (destination: AcceptedDeliveryDestination, tenantId: string) => {
  if (destination.kind === 'PICKUP') {
    return destination.pickup.pickupDestinationRef.tenantId === tenantId;
  }
  if (destination.source.kind !== 'SAVED_ADDRESS') {
    return true;
  }
  if (destination.source.savedAddressRef.tenantId !== tenantId) {
    return false;
  }
  return (
    destination.source.originKind === 'COMMERCE_ONLY' ||
    (destination.source.storedContactPointRef.tenantId === tenantId &&
      destination.source.storedPartyRef.tenantId === tenantId &&
      destination.source.currentContactPointRef.tenantId === tenantId &&
      destination.source.currentPartyRef.tenantId === tenantId)
  );
};

const deliveryProposalMatchesTenant = (proposal: CurrentDeliveryProposal, tenantId: string) =>
  proposal.productQuantities.every(({ productRef }) => productRef.tenantId === tenantId) &&
  (proposal.carrierRef === undefined || proposal.carrierRef.tenantId === tenantId) &&
  (proposal.deliveryMethodRef === undefined || proposal.deliveryMethodRef.tenantId === tenantId);

const deliveryDestinationDecisionIsCoherent = (
  destination: AcceptedDeliveryDestination,
  proposal: CurrentDeliveryProposal,
  purchasingContext: CurrentPurchaseResolutionContext,
  subject: PurchaseResolutionSubject,
) => {
  const { tenantId } = purchasingContext;
  return (
    (subject.kind === 'GUEST' || subject.profile.profileRef.tenantId === tenantId) &&
    purchasingContext.sellingLegalEntityRef.tenantId === tenantId &&
    deliveryDestinationMatchesTenant(destination, tenantId) &&
    deliveryProposalMatchesTenant(proposal, tenantId)
  );
};

const DeliveryDestinationDecisionBundleSchema = Schema.Struct({
  acceptedHandoff: Schema.Literal('ORDER_ACCEPTANCE_DELIVERY_DESTINATION_V1'),
  deliveryEvidence: ResolutionDecisionEvidenceSchema,
  destination: AcceptedDeliveryDestinationSchema,
  fulfillmentEvidence: ResolutionDecisionEvidenceSchema,
  proposal: CurrentDeliveryProposalSchema,
  purchasingContext: CurrentPurchaseResolutionContextSchema,
  sourceRevisions: ResolutionSourceRevisionVectorSchema,
  subject: PurchaseResolutionSubjectSchema,
}).check(
  Schema.makeFilter(({ destination, proposal, purchasingContext, subject }) =>
    deliveryDestinationDecisionIsCoherent(destination, proposal, purchasingContext, subject)
      ? undefined
      : 'Delivery Destination decision references must belong to the trusted purchase Tenant',
  ),
);

const DeliveryNotRequiredDecisionBundleSchema = Schema.Struct({
  acceptedHandoff: Schema.Literal('ORDER_ACCEPTANCE_NO_DELIVERY_V1'),
  fulfillmentEvidence: ResolutionDecisionEvidenceSchema,
  proposal: CurrentDeliveryProposalSchema,
  purchasingContext: CurrentPurchaseResolutionContextSchema,
  sourceRevisions: ResolutionSourceRevisionVectorSchema,
  subject: PurchaseResolutionSubjectSchema,
}).check(
  Schema.makeFilter(({ proposal, purchasingContext, subject }) => {
    const { tenantId } = purchasingContext;
    const proposalMatches =
      proposal.productQuantities.every(({ productRef }) => productRef.tenantId === tenantId) &&
      (proposal.carrierRef === undefined || proposal.carrierRef.tenantId === tenantId) &&
      (proposal.deliveryMethodRef === undefined || proposal.deliveryMethodRef.tenantId === tenantId);
    const subjectMatches = subject.kind === 'GUEST' || subject.profile.profileRef.tenantId === tenantId;
    return subjectMatches && purchasingContext.sellingLegalEntityRef.tenantId === tenantId && proposalMatches
      ? undefined
      : 'No-delivery decision references must belong to the trusted purchase Tenant';
  }),
);

export const DeliveryDestinationResolutionSchema = Schema.Union([
  Schema.Struct({
    decisionBundle: DeliveryDestinationDecisionBundleSchema,
    kind: Schema.Literal('DELIVERY_DESTINATION_RESOLVED'),
    source: Schema.Literals(['EXPLICIT', 'DEFAULT', 'POLICY']),
  }),
  Schema.Struct({
    decisionBundle: DeliveryNotRequiredDecisionBundleSchema,
    kind: Schema.Literal('DELIVERY_NOT_REQUIRED'),
  }),
  Schema.Struct({
    kind: Schema.Literals([
      'EXPLICIT_CHOICE_INVALID',
      'DELIVERY_DESTINATION_REQUIRED',
      'DEFAULT_DESTINATION_INVALID',
      'DESTINATION_NOT_DELIVERABLE',
      'PICKUP_DESTINATION_UNAVAILABLE_OR_EXPIRED',
      'INCONSISTENT_CONFIGURATION',
      'STALE_SOURCE',
    ]),
    reason: Schema.String,
  }),
]);
export type DeliveryDestinationResolution = typeof DeliveryDestinationResolutionSchema.Type;
