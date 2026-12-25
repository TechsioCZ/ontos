import { Schema } from 'effect';
import { PartyContactPointRefSchema, PartyRefSchema } from './party-refs.ts';
import { SavedAddressViewRefSchema as SavedAddressRefSchema } from './customer-profile-ref.ts';
import { AddressBookProfileSchema } from './saved-address-fields.ts';
import { ProfileInstantSchema, SellingLegalEntityRefSchema } from './profile-fields.ts';

export const StableTextSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
export const PositiveRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const ResolutionTenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('ResolutionTenantId'),
  Schema.decodeTo(Schema.String),
);
const ResolutionCartIdSchema = StableTextSchema.pipe(Schema.brand('ResolutionCartId'), Schema.decodeTo(Schema.String));
const ResolutionChannelIdSchema = StableTextSchema.pipe(
  Schema.brand('ResolutionChannelId'),
  Schema.decodeTo(Schema.String),
);
const ResolutionMarketIdSchema = StableTextSchema.pipe(
  Schema.brand('ResolutionMarketId'),
  Schema.decodeTo(Schema.String),
);
const ResolutionLegalEntityIdSchema = StableTextSchema.pipe(
  Schema.brand('ResolutionLegalEntityId'),
  Schema.decodeTo(Schema.String),
);
const ResolutionStorefrontIdSchema = StableTextSchema.pipe(
  Schema.brand('ResolutionStorefrontId'),
  Schema.decodeTo(Schema.String),
);
const ResolutionPrincipalIdSchema = StableTextSchema.pipe(
  Schema.brand('ResolutionPrincipalId'),
  Schema.decodeTo(Schema.String),
);
export const ResolutionModuleIdSchema = StableTextSchema.pipe(
  Schema.brand('ResolutionModuleId'),
  Schema.decodeTo(Schema.String),
);
export const ResolutionResourceIdSchema = StableTextSchema.pipe(
  Schema.brand('ResolutionResourceId'),
  Schema.decodeTo(Schema.String),
);

const ResolutionSourceRevisionSchema = Schema.Struct({
  revision: StableTextSchema,
  source: StableTextSchema,
});
export const ResolutionSourceRevisionVectorSchema = Schema.Array(ResolutionSourceRevisionSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
  Schema.makeFilter((values) =>
    new Set(values.map(({ source }) => source)).size === values.length
      ? undefined
      : 'Resolution source revisions must contain one value per source',
  ),
);
export type ResolutionSourceRevisionVector = typeof ResolutionSourceRevisionVectorSchema.Type;

export const PurchaseResolutionContextClaimSchema = Schema.Struct({
  cartId: ResolutionCartIdSchema,
  channelId: ResolutionChannelIdSchema,
  expectedProposalRevision: PositiveRevisionSchema,
  expectedSourceRevisions: ResolutionSourceRevisionVectorSchema,
  marketId: ResolutionMarketIdSchema,
  sellingLegalEntityId: ResolutionLegalEntityIdSchema,
  storefrontId: ResolutionStorefrontIdSchema,
  tenantId: ResolutionTenantIdSchema,
});
export type PurchaseResolutionContextClaim = typeof PurchaseResolutionContextClaimSchema.Type;

const ResolutionActorSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('PRINCIPAL'), principalId: ResolutionPrincipalIdSchema }),
  Schema.Struct({
    guestEvidenceRef: StableTextSchema,
    guestSessionRef: StableTextSchema,
    kind: Schema.Literal('GUEST'),
  }),
]);

export const CurrentPurchaseResolutionContextSchema = Schema.Struct({
  actor: ResolutionActorSchema,
  cartId: ResolutionCartIdSchema,
  channelId: ResolutionChannelIdSchema,
  decidedAt: ProfileInstantSchema,
  marketId: ResolutionMarketIdSchema,
  proposalRevision: PositiveRevisionSchema,
  sellingLegalEntityRef: SellingLegalEntityRefSchema,
  storefrontId: ResolutionStorefrontIdSchema,
  tenantId: ResolutionTenantIdSchema,
});
export type CurrentPurchaseResolutionContext = typeof CurrentPurchaseResolutionContextSchema.Type;

export const ResolutionDecisionEvidenceSchema = Schema.Struct({
  decidedAt: ProfileInstantSchema,
  decisionRef: StableTextSchema,
  owner: Schema.Literals([
    'PARTY_REGISTRY',
    'CUSTOMER_COMMERCE_POLICY',
    'TAX',
    'BILLING_DOCUMENTS',
    'FULFILLMENT',
    'DELIVERY_AVAILABILITY',
    'PICKUP_PROVIDER',
  ]),
  revision: StableTextSchema,
  validUntil: Schema.optional(ProfileInstantSchema),
});
export type ResolutionDecisionEvidence = typeof ResolutionDecisionEvidenceSchema.Type;

export const PurchaseResolutionSubjectSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('PROFILE'), profile: AddressBookProfileSchema }),
  Schema.Struct({
    guestEvidenceRef: StableTextSchema,
    guestSessionRef: StableTextSchema,
    kind: Schema.Literal('GUEST'),
  }),
]);
export type PurchaseResolutionSubject = typeof PurchaseResolutionSubjectSchema.Type;
export const ResolvedSavedAddressSourceSchema = Schema.Union([
  Schema.Struct({
    currentContactPointRef: PartyContactPointRefSchema,
    currentPartyRef: PartyRefSchema,
    currentSourceRevision: PositiveRevisionSchema,
    kind: Schema.Literal('SAVED_ADDRESS'),
    originKind: Schema.Literal('PARTY_BACKED'),
    savedAddressRef: SavedAddressRefSchema,
    savedAddressRevision: PositiveRevisionSchema,
    storedContactPointRef: PartyContactPointRefSchema,
    storedPartyRef: PartyRefSchema,
    storedSourceRevision: PositiveRevisionSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal('SAVED_ADDRESS'),
    originKind: Schema.Literal('COMMERCE_ONLY'),
    savedAddressRef: SavedAddressRefSchema,
    savedAddressRevision: PositiveRevisionSchema,
  }),
]);
