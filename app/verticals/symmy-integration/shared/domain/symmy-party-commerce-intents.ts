import { ImportBuyerVatStatusPayloadSchema } from '@app/tax/actions/import-buyer-vat-status';
import { ChangeOrganizationCustomerProfileIcoPayloadSchema } from '@app/commerce-customer-context/domain/organization-profile-ico';
import { OrganizationBusinessSourceReferenceSchema } from '@app/party-registry/apis/organization-record-facts';
import { CustomerProfileSourceFactsRequestSchema } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { AddSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/add-saved-address-action';
import { UpdateSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/update-saved-address-action';
import { RemoveSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/remove-saved-address-action';
import {
  AddContactPointPayloadSchema,
  CounterpartyCustomerOnboardPayloadSchema,
  CounterpartyCustomerOnboardResultSchema,
  EndContactPointPayloadSchema,
  UpdateContactPointPayloadSchema,
  CorrectPartyFactPayloadSchema,
  CreatePartyPayloadSchema,
  MatchPartyPayloadSchema,
  ResolvePartyCommandCommitPayloadSchema,
  UpdatePartyPayloadSchema,
} from '@app/party-registry/api';
import { AssignCustomerPriceGroupPayloadSchema } from '@app/commerce-customer-context/api/assign-customer-price-group-action';
import { AssignCounterpartyPriceGroupPayloadSchema } from '@app/commerce-customer-context/api/assign-counterparty-price-group-action';
import { CustomerPriceGroupAssignmentReceiptRequestSchema } from '@app/commerce-customer-context/api/customer-price-group-assignment-receipt';
import { ApplyCustomerGroupMembershipSourcePayloadSchema } from '@app/commerce-customer-context/api/apply-customer-group-membership-source-action';
import { ChangeCustomerProfileIcoPayloadSchema } from '@app/commerce-customer-context/api/change-customer-profile-ico-action';
import { CreateCounterpartyPurchasingProfilePayloadSchema } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profile-action';
import { CreateCustomerGroupPayloadSchema } from '@app/commerce-customer-context/api/create-customer-group-action';
import { EnsureRetailCustomerProfilePayloadSchema } from '@app/commerce-customer-context/api/ensure-retail-customer-profile-action';
import { UpdateCustomerGroupPayloadSchema } from '@app/commerce-customer-context/api/update-customer-group-action';
import { ReplacePartyOfficialIdentifierPayloadSchema } from '@app/party-registry/actions/replace-party-official-identifier';
import { SetCustomerProfileNotePayloadSchema } from '@app/commerce-customer-context/actions/set-customer-profile-note';
import { Match, Option, Schema, Struct } from 'effect';
import type { SymmyOwnerEffectRef } from '@app/shared-contracts/symmy';
import { PartySourceContactResultSchema } from '@app/party-registry/apis/party-source-effect-receipt';
import { CounterpartyRefSchema } from '@app/party-registry-contracts/resources/counterparty';
import { PartyContactPointRefSchema } from '@app/party-registry/resources/party-contact-point';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { RetailCustomerProfileRefSchema } from '@app/commerce-customer-context/resources/retail-customer-profile';
import { CounterpartyPurchasingProfileRefSchema } from '@app/commerce-customer-context/resources/counterparty-purchasing-profile';

const dependencyKey = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/u));
const partyDependency = Schema.Struct({
  effectKey: dependencyKey.pipe(Schema.brand('SymmyPartyDependencyEffectKey')),
  itemKey: dependencyKey.pipe(Schema.brand('SymmyPartyDependencyItemKey')),
});
const retailSubject = EnsureRetailCustomerProfilePayloadSchema.fields.subject.fields;
const retailProfileFromPartyPayload = Schema.Struct({
  ...EnsureRetailCustomerProfilePayloadSchema.fields,
  subject: Schema.Struct({ kind: retailSubject.kind, sellingLegalEntityRef: retailSubject.sellingLegalEntityRef }),
});

const onboardFromPartyPayload = Schema.Struct({
  counterpartyProvenance: CounterpartyCustomerOnboardPayloadSchema.fields.counterpartyProvenance,
  customerEvidence: CounterpartyCustomerOnboardPayloadSchema.fields.customerEvidence,
  sourceReference: CounterpartyCustomerOnboardPayloadSchema.fields.sourceReference,
  validFrom: CounterpartyCustomerOnboardPayloadSchema.fields.validFrom,
  validTo: CounterpartyCustomerOnboardPayloadSchema.fields.validTo,
});
const contactFromPartyPayload = Schema.Struct({
  contactPoint: AddContactPointPayloadSchema.fields.contactPoint,
  privacyClassification: AddContactPointPayloadSchema.fields.privacyClassification,
  provenance: AddContactPointPayloadSchema.fields.provenance,
  sourceReference: AddContactPointPayloadSchema.fields.sourceReference,
  validFrom: AddContactPointPayloadSchema.fields.validFrom,
});
const counterpartySubject = CreateCounterpartyPurchasingProfilePayloadSchema.fields.subject.fields;
const counterpartyProfileFromCounterpartyPayload = Schema.Struct({
  ...Struct.omit(CreateCounterpartyPurchasingProfilePayloadSchema.fields, ['sourceOrganizationWitness']),
  subject: Schema.Struct({
    kind: counterpartySubject.kind,
    sellingLegalEntityRef: counterpartySubject.sellingLegalEntityRef,
  }),
});

/**
 * The company ICO of a profile the same job creates: the profile and the effect id are the two facts the owner action
 * needs that no plan can name before the job ran, so the intent carries every other field of a first SET.
 */
const [organizationIcoSet, , organizationIcoEnd] = ChangeOrganizationCustomerProfileIcoPayloadSchema.members;
const organizationIcoFromProfilePayload = Schema.Union([
  Schema.Struct({
    countryCode: organizationIcoSet.fields.countryCode,
    effectiveAt: organizationIcoSet.fields.effectiveAt,
    expectedRevision: organizationIcoSet.fields.expectedRevision,
    identifier: organizationIcoSet.fields.identifier,
    operation: organizationIcoSet.fields.operation,
    originalInput: organizationIcoSet.fields.originalInput,
  }),
  /** The source no longer states an ICO it holds. It ends only the revision the plan read, never a later one. */
  Schema.Struct({
    countryCode: organizationIcoEnd.fields.countryCode,
    effectiveAt: organizationIcoEnd.fields.effectiveAt,
    expectedRevision: organizationIcoEnd.fields.expectedRevision,
    operation: organizationIcoEnd.fields.operation,
  }),
]);

const replaceOfficialIdentifier = ReplacePartyOfficialIdentifierPayloadSchema.fields;
/** Everything of the DIC change but the Party, which the parent effect names. */
const replaceOfficialIdentifierFromPartyPayload = Schema.Struct({
  effectiveAt: replaceOfficialIdentifier.effectiveAt,
  identifierType: replaceOfficialIdentifier.identifierType,
  provenanceMethod: replaceOfficialIdentifier.provenanceMethod,
  provenanceSource: replaceOfficialIdentifier.provenanceSource,
  sourceReference: replaceOfficialIdentifier.sourceReference,
  value: replaceOfficialIdentifier.value,
});

/** The note of a profile the same job ensures. The profile is named by the parent effect. */
const setCustomerProfileNoteFromProfilePayload = Schema.Struct({
  note: SetCustomerProfileNotePayloadSchema.fields.note,
  source: SetCustomerProfileNotePayloadSchema.fields.source,
});

/** The names the ERP states now. The Party and its current revision are read when the effect runs. */
const alignPartyNamesPayload = Schema.Struct({
  businessName: UpdatePartyPayloadSchema.fields.businessName,
  firstName: UpdatePartyPayloadSchema.fields.firstName,
  lastName: UpdatePartyPayloadSchema.fields.lastName,
  provenanceMethod: UpdatePartyPayloadSchema.fields.provenanceMethod,
  provenanceSource: UpdatePartyPayloadSchema.fields.provenanceSource,
  subjectEvidence: UpdatePartyPayloadSchema.fields.subjectEvidence,
  validFrom: UpdatePartyPayloadSchema.fields.validFrom,
});

const savedAddressFromReceiptsPayload = Schema.Struct({
  companyName: AddSavedAddressPayloadSchema.fields.companyName,
  label: AddSavedAddressPayloadSchema.fields.label,
  phone: AddSavedAddressPayloadSchema.fields.phone,
  purposes: AddSavedAddressPayloadSchema.fields.purposes,
  reason: AddSavedAddressPayloadSchema.fields.reason,
  recipientName: AddSavedAddressPayloadSchema.fields.recipientName,
  source: AddSavedAddressPayloadSchema.fields.source,
});
/** A Commerce-only address names its postal address itself, so no Party contact point stands behind it. */
const savedAddressFromProfilePayload = Schema.Struct({
  ...savedAddressFromReceiptsPayload.fields,
  postalAddress: AddSavedAddressPayloadSchema.fields.origin.members[1].fields.postalAddress.schema.members[0],
});

/** Internal normalized inputs retain the complete native owner contract, including evidence and meaning. */
const buyerVat = ImportBuyerVatStatusPayloadSchema.fields;
export const SymmyPartyCommerceIntentSchema = Schema.Union([
  Schema.TaggedStruct('ImportBuyerVatStatusFromCounterparty', {
    fromCounterpartyEffect: partyDependency,
    payload: Schema.Struct({
      issuerId: buyerVat.issuerId,
      observedAt: Schema.toEncoded(buyerVat.observedAt),
      routeId: buyerVat.routeId,
      sourceNamespace: buyerVat.sourceNamespace,
      sourceRecordId: buyerVat.sourceRecordId,
      sourceRevision: buyerVat.sourceRevision,
      vatPayer: buyerVat.vatPayer,
    }),
  }),
  Schema.TaggedStruct('ImportBuyerVatStatus', { payload: Schema.toEncoded(ImportBuyerVatStatusPayloadSchema) }),
  Schema.TaggedStruct('AddSavedAddress', { payload: Schema.toEncoded(AddSavedAddressPayloadSchema) }),
  Schema.TaggedStruct('UpdateSavedAddress', { payload: Schema.toEncoded(UpdateSavedAddressPayloadSchema) }),
  Schema.TaggedStruct('RemoveSavedAddress', { payload: Schema.toEncoded(RemoveSavedAddressPayloadSchema) }),
  Schema.TaggedStruct('AddSavedRetailAddressFromOwnerReceipts', {
    fromContactPointEffect: partyDependency,
    fromProfileEffect: partyDependency,
    payload: Schema.toEncoded(savedAddressFromReceiptsPayload),
  }),
  Schema.TaggedStruct('AddSavedCounterpartyAddressFromOwnerReceipts', {
    fromContactPointEffect: partyDependency,
    fromCounterpartyEffect: partyDependency,
    fromProfileEffect: partyDependency,
    payload: Schema.toEncoded(savedAddressFromReceiptsPayload),
  }),
  Schema.TaggedStruct('AddSavedRetailAddressFromProfileEffect', {
    fromProfileEffect: partyDependency,
    payload: Schema.toEncoded(savedAddressFromProfilePayload),
  }),
  Schema.TaggedStruct('AddSavedCounterpartyAddressFromProfileEffect', {
    fromCounterpartyEffect: partyDependency,
    fromProfileEffect: partyDependency,
    payload: Schema.toEncoded(savedAddressFromProfilePayload),
  }),
  Schema.TaggedStruct('OnboardCounterpartyCustomer', {
    payload: Schema.toEncoded(CounterpartyCustomerOnboardPayloadSchema),
  }),
  Schema.TaggedStruct('AddPartyContactPoint', { payload: Schema.toEncoded(AddContactPointPayloadSchema) }),
  Schema.TaggedStruct('UpdatePartyContactPoint', { payload: Schema.toEncoded(UpdateContactPointPayloadSchema) }),
  Schema.TaggedStruct('EndPartyContactPoint', { payload: Schema.toEncoded(EndContactPointPayloadSchema) }),
  Schema.TaggedStruct('OnboardCounterpartyCustomerFromParty', {
    fromPartyEffect: partyDependency,
    payload: Schema.toEncoded(onboardFromPartyPayload),
  }),
  Schema.TaggedStruct('AddPartyContactPointFromParty', {
    fromPartyEffect: partyDependency,
    payload: Schema.toEncoded(contactFromPartyPayload),
  }),
  Schema.TaggedStruct('ReplaceOfficialIdentifierFromParty', {
    fromPartyEffect: partyDependency,
    payload: Schema.toEncoded(replaceOfficialIdentifierFromPartyPayload),
    // The observation of the customer item itself, which is what Privacy checks before the change is resolved.
    sourceReference: OrganizationBusinessSourceReferenceSchema,
  }),
  Schema.TaggedStruct('ReplaceOfficialIdentifier', {
    payload: Schema.toEncoded(ReplacePartyOfficialIdentifierPayloadSchema),
  }),
  Schema.TaggedStruct('SetCustomerProfileNoteFromProfileEffect', {
    fromProfileEffect: partyDependency,
    payload: Schema.toEncoded(setCustomerProfileNoteFromProfilePayload),
  }),
  Schema.TaggedStruct('SetCustomerProfileNote', {
    payload: Schema.toEncoded(SetCustomerProfileNotePayloadSchema),
  }),
  /**
   * The owner already holds what the source states, or the source stated the same record twice: the effect settles
   * without any owner write.
   */
  Schema.TaggedStruct('NoOwnerWrite', {
    /** A price list assignment the customer held at admission: it is read again before the effect says so. */
    keptAssignment: Schema.optionalKey(
      Schema.Struct({
        priceGroupRef: Schema.toEncoded(AssignCustomerPriceGroupPayloadSchema.fields.priceGroupRef),
        request: Schema.toEncoded(CustomerProfileSourceFactsRequestSchema),
      }),
    ),
    sourceReference: Schema.optionalKey(OrganizationBusinessSourceReferenceSchema),
    status: Schema.Literals(['accepted_no_change', 'duplicate']),
  }),
  Schema.TaggedStruct('AlignPartyNamesFromParty', {
    fromPartyEffect: partyDependency,
    payload: Schema.toEncoded(alignPartyNamesPayload),
    // The observation of the customer item itself, which is what Privacy checks before the update is resolved.
    sourceReference: OrganizationBusinessSourceReferenceSchema,
  }),
  Schema.TaggedStruct('CreateCounterpartyProfileFromCounterparty', {
    fromCounterpartyEffect: partyDependency,
    payload: Schema.toEncoded(counterpartyProfileFromCounterpartyPayload),
  }),

  Schema.TaggedStruct('EnsureRetailProfileFromParty', {
    fromPartyEffect: partyDependency,
    payload: Schema.toEncoded(retailProfileFromPartyPayload),
  }),

  Schema.TaggedStruct('AssignCustomerPriceGroup', {
    authorizationSubject: CustomerPriceGroupAssignmentReceiptRequestSchema.fields.authorizationSubject,
    payload: Schema.toEncoded(AssignCustomerPriceGroupPayloadSchema),
  }),
  Schema.TaggedStruct('AssignCounterpartyPriceGroup', {
    authorizationSubject: CustomerPriceGroupAssignmentReceiptRequestSchema.fields.authorizationSubject,
    payload: Schema.toEncoded(AssignCounterpartyPriceGroupPayloadSchema),
  }),
  Schema.TaggedStruct('PartyCreate', { payload: Schema.toEncoded(CreatePartyPayloadSchema) }),
  Schema.TaggedStruct('PartyMatch', { payload: Schema.toEncoded(MatchPartyPayloadSchema) }),
  Schema.TaggedStruct('PartyUpdate', { payload: Schema.toEncoded(UpdatePartyPayloadSchema) }),
  Schema.TaggedStruct('PartyCorrect', { payload: Schema.toEncoded(CorrectPartyFactPayloadSchema) }),
  Schema.TaggedStruct('CustomerGroupCreate', { payload: Schema.toEncoded(CreateCustomerGroupPayloadSchema) }),
  Schema.TaggedStruct('CustomerGroupUpdate', { payload: Schema.toEncoded(UpdateCustomerGroupPayloadSchema) }),
  Schema.TaggedStruct('CustomerGroupMembership', {
    payload: Schema.toEncoded(ApplyCustomerGroupMembershipSourcePayloadSchema),
  }),
  Schema.TaggedStruct('OrganizationCustomerProfileIco', {
    payload: Schema.toEncoded(ChangeOrganizationCustomerProfileIcoPayloadSchema),
    sourceReference: OrganizationBusinessSourceReferenceSchema,
  }),
  Schema.TaggedStruct('OrganizationCustomerProfileIcoFromProfileEffect', {
    fromProfileEffect: partyDependency,
    payload: Schema.toEncoded(organizationIcoFromProfilePayload).check(
      Schema.makeFilter((input) =>
        input.operation === 'END' || input.originalInput === input.identifier.value
          ? undefined
          : 'The original numeric digits must equal the accepted input',
      ),
    ),
    sourceReference: OrganizationBusinessSourceReferenceSchema,
  }),
  Schema.TaggedStruct('CustomerProfileIco', { payload: Schema.toEncoded(ChangeCustomerProfileIcoPayloadSchema) }),
  Schema.TaggedStruct('EnsureRetailProfile', { payload: Schema.toEncoded(EnsureRetailCustomerProfilePayloadSchema) }),
  Schema.TaggedStruct('CreateCounterpartyProfile', {
    payload: Schema.toEncoded(CreateCounterpartyPurchasingProfilePayloadSchema),
  }),
]);
export type SymmyPartyCommerceIntent = typeof SymmyPartyCommerceIntentSchema.Type;
type MembershipIntentPayload = Extract<
  SymmyPartyCommerceIntent,
  { readonly _tag: 'CustomerGroupMembership' }
>['payload'];
/** The exact customer record an ERP assignment was resolved from. Only an assignment names one. */
export const symmyMembershipCustomerSource = (payload: MembershipIntentPayload) =>
  Option.getOrUndefined(
    Match.value(payload).pipe(
      Match.when({ operation: 'ASSIGN' }, ({ customerSource }) => Option.fromUndefinedOr(customerSource)),
      Match.orElse(() => Option.none()),
    ),
  );

const invocationId = Schema.optionalKey(ResolvePartyCommandCommitPayloadSchema.fields.invocationId);
/** Minimal private dependency receipts; no names, contacts or source document bodies. */
export const SymmyPartyCommerceOwnerReceiptSchema = Schema.Union([
  Schema.TaggedStruct('CounterpartyCustomerOnboarded', {
    actionInvocationId: invocationId,
    counterpartyRef: CounterpartyRefSchema,
    legalEntityRef: Schema.optionalKey(CounterpartyCustomerOnboardResultSchema.fields.legalEntityRef),
    partyRef: PartyRefSchema,
    rolePeriodRef: Schema.optionalKey(CounterpartyCustomerOnboardResultSchema.fields.rolePeriodRef),
  }),
  Schema.TaggedStruct('PartyContactPointAdded', {
    actionInvocationId: invocationId,
    contactPointRef: PartyContactPointRefSchema,
    partyRef: PartyRefSchema,
    revision: PartySourceContactResultSchema.fields.revision,
  }),

  Schema.TaggedStruct('PartyCreated', { actionInvocationId: invocationId, partyRef: PartyRefSchema }),
  Schema.TaggedStruct('PartyMatched', {
    actionInvocationId: invocationId,
    partyRef: PartyRefSchema,
    // Only the customer import keeps a matched Party whose facts differ: its name update effect acts on it.
    suppliedFactsDiffer: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct('RetailProfileEnsured', {
    actionInvocationId: invocationId,
    partyRef: PartyRefSchema,
    profileRef: RetailCustomerProfileRefSchema,
  }),
  Schema.TaggedStruct('CounterpartyProfileCreated', {
    actionInvocationId: invocationId,
    counterpartyRef: CounterpartyRefSchema,
    profileRef: CounterpartyPurchasingProfileRefSchema,
  }),
]);
export type SymmyPartyCommerceOwnerReceipt = typeof SymmyPartyCommerceOwnerReceiptSchema.Type;

/** Only the integration effect's bookkeeping identity is assigned here. Source occurrence is preserved. */
export const materializeSymmyPartyCommerceIntent = (
  intent: SymmyPartyCommerceIntent,
  ref: SymmyOwnerEffectRef,
): SymmyPartyCommerceIntent =>
  Match.value(intent).pipe(
    Match.tags({
      AddPartyContactPoint: (value) => value,
      AddPartyContactPointFromParty: (value) => value,
      AddSavedAddress: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      AddSavedCounterpartyAddressFromOwnerReceipts: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      AddSavedCounterpartyAddressFromProfileEffect: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      AddSavedRetailAddressFromOwnerReceipts: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      AddSavedRetailAddressFromProfileEffect: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      AlignPartyNamesFromParty: (value) => value,
      AssignCounterpartyPriceGroup: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      AssignCustomerPriceGroup: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      CreateCounterpartyProfile: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      CreateCounterpartyProfileFromCounterparty: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      CustomerGroupCreate: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      CustomerGroupMembership: (value) => ({
        ...value,
        payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } },
      }),
      CustomerGroupUpdate: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      CustomerProfileIco: (value) => ({ ...value, payload: { ...value.payload, effectId: ref.effectId } }),
      EndPartyContactPoint: (value) => value,
      EnsureRetailProfile: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      EnsureRetailProfileFromParty: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      ImportBuyerVatStatus: (value) => value,
      ImportBuyerVatStatusFromCounterparty: (value) => value,
      NoOwnerWrite: (value) => value,
      OnboardCounterpartyCustomer: (value) => value,
      OnboardCounterpartyCustomerFromParty: (value) => value,
      OrganizationCustomerProfileIco: (value) => ({ ...value, payload: { ...value.payload, effectId: ref.effectId } }),
      OrganizationCustomerProfileIcoFromProfileEffect: (value) => value,
      PartyCorrect: (value) => value,
      PartyCreate: (value) => value,
      PartyMatch: (value) => value,
      PartyUpdate: (value) => value,
      RemoveSavedAddress: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
      ReplaceOfficialIdentifier: (value) => value,
      ReplaceOfficialIdentifierFromParty: (value) => value,
      SetCustomerProfileNote: (value) => ({
        ...value,
        payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } },
      }),
      SetCustomerProfileNoteFromProfileEffect: (value) => ({
        ...value,
        payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } },
      }),
      UpdatePartyContactPoint: (value) => value,
      UpdateSavedAddress: (value) =>
        value.payload.source === undefined
          ? value
          : { ...value, payload: { ...value.payload, source: { ...value.payload.source, effectId: ref.effectId } } },
    }),
    Match.exhaustive,
  );

/** Resolve only the one canonical Party returned by the explicitly named successful parent effect. */
export const resolveSymmyRetailProfileParty = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'EnsureRetailProfileFromParty' }>,
  receipt: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'PartyCreated' | 'PartyMatched' }>,
): Extract<SymmyPartyCommerceIntent, { readonly _tag: 'EnsureRetailProfile' }> => ({
  _tag: 'EnsureRetailProfile',
  payload: { ...intent.payload, subject: { ...intent.payload.subject, partyRef: receipt.partyRef } },
});

export const resolveSymmyCounterpartyOnboardParty = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'OnboardCounterpartyCustomerFromParty' }>,
  receipt: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'PartyCreated' | 'PartyMatched' }>,
): Extract<SymmyPartyCommerceIntent, { readonly _tag: 'OnboardCounterpartyCustomer' }> => ({
  _tag: 'OnboardCounterpartyCustomer',
  payload: { ...intent.payload, partyRef: receipt.partyRef },
});
export const resolveSymmyContactPointParty = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddPartyContactPointFromParty' }>,
  receipt: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'PartyCreated' | 'PartyMatched' }>,
): Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddPartyContactPoint' }> => ({
  _tag: 'AddPartyContactPoint',
  payload: { ...intent.payload, partyRef: receipt.partyRef },
});
export const resolveSymmyCounterpartyProfileCounterparty = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CreateCounterpartyProfileFromCounterparty' }>,
  receipt: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'CounterpartyCustomerOnboarded' }>,
): Extract<SymmyPartyCommerceIntent, { readonly _tag: 'CreateCounterpartyProfile' }> => ({
  _tag: 'CreateCounterpartyProfile',
  payload: { ...intent.payload, subject: { ...intent.payload.subject, counterpartyRef: receipt.counterpartyRef } },
});

/** A saved address cites the actual acknowledged ContactPoint and its actual profile owner. */
export const resolveSymmyRetailSavedAddress = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddSavedRetailAddressFromOwnerReceipts' }>,
  profile: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'RetailProfileEnsured' }>,
  contact: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'PartyContactPointAdded' }>,
): Option.Option<Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddSavedAddress' }>> =>
  profile.partyRef.resourceId === contact.partyRef.resourceId && profile.partyRef.tenantId === contact.partyRef.tenantId
    ? Option.some({
        _tag: 'AddSavedAddress',
        payload: {
          ...intent.payload,
          origin: {
            contactPointRef: contact.contactPointRef,
            kind: 'PARTY_BACKED',
            partyRef: contact.partyRef,
            sourceRevision: contact.revision,
          },
          profile: { kind: 'RETAIL', profileRef: profile.profileRef },
        },
      })
    : Option.none();
export const resolveSymmyCounterpartySavedAddress = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddSavedCounterpartyAddressFromOwnerReceipts' }>,
  profile: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'CounterpartyProfileCreated' }>,
  contact: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'PartyContactPointAdded' }>,
  counterparty: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'CounterpartyCustomerOnboarded' }>,
): Option.Option<Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddSavedAddress' }>> =>
  profile.counterpartyRef.resourceId === counterparty.counterpartyRef.resourceId &&
  profile.counterpartyRef.tenantId === counterparty.counterpartyRef.tenantId &&
  counterparty.partyRef.resourceId === contact.partyRef.resourceId &&
  counterparty.partyRef.tenantId === contact.partyRef.tenantId
    ? Option.some({
        _tag: 'AddSavedAddress',
        payload: {
          ...intent.payload,
          origin: {
            contactPointRef: contact.contactPointRef,
            kind: 'PARTY_BACKED',
            partyRef: contact.partyRef,
            sourceRevision: contact.revision,
          },
          profile: {
            counterpartyRef: counterparty.counterpartyRef,
            kind: 'COUNTERPARTY',
            profileRef: profile.profileRef,
          },
        },
      })
    : Option.none();

export const resolveSymmyOfficialIdentifierParty = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'ReplaceOfficialIdentifierFromParty' }>,
  partyRef: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'ReplaceOfficialIdentifier' }>['payload']['partyRef'],
): Extract<SymmyPartyCommerceIntent, { readonly _tag: 'ReplaceOfficialIdentifier' }> => ({
  _tag: 'ReplaceOfficialIdentifier',
  payload: { ...intent.payload, partyRef },
});

export const resolveSymmyCustomerProfileNote = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'SetCustomerProfileNoteFromProfileEffect' }>,
  profileRef: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'SetCustomerProfileNote' }>['payload']['profileRef'],
): Extract<SymmyPartyCommerceIntent, { readonly _tag: 'SetCustomerProfileNote' }> => ({
  _tag: 'SetCustomerProfileNote',
  payload: { ...intent.payload, profileRef },
});

export const resolveSymmyAlignedPartyNames = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AlignPartyNamesFromParty' }>,
  partyRef: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'PartyUpdate' }>['payload']['partyRef'],
  expectedRevision: number,
): Extract<SymmyPartyCommerceIntent, { readonly _tag: 'PartyUpdate' }> => ({
  _tag: 'PartyUpdate',
  payload: { ...intent.payload, expectedRevision, partyRef },
});

type CommerceOnlyAddressIntent = Extract<
  SymmyPartyCommerceIntent,
  { readonly _tag: 'AddSavedCounterpartyAddressFromProfileEffect' | 'AddSavedRetailAddressFromProfileEffect' }
>;
type ResolvedSavedAddress = Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddSavedAddress' }>;

/** The Commerce-only origin names the postal address itself; no Party contact point stands behind it. */
const commerceOnlyAddress = (
  intent: CommerceOnlyAddressIntent,
  profile: ResolvedSavedAddress['payload']['profile'],
): ResolvedSavedAddress => ({
  _tag: 'AddSavedAddress',
  payload: {
    ...Struct.omit(intent.payload, ['postalAddress']),
    origin: { kind: 'COMMERCE_ONLY', postalAddress: intent.payload.postalAddress },
    profile,
  },
});

/** The ICO goes to the actual profile the parent effect created or found, under the effect id of this effect. */
export const resolveSymmyOrganizationProfileIco = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'OrganizationCustomerProfileIcoFromProfileEffect' }>,
  profile: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'CounterpartyProfileCreated' }>,
  effectId: string,
): Extract<SymmyPartyCommerceIntent, { readonly _tag: 'OrganizationCustomerProfileIco' }> => ({
  _tag: 'OrganizationCustomerProfileIco',
  payload: { ...intent.payload, effectId, profileRef: profile.profileRef },
  sourceReference: intent.sourceReference,
});

/** A Retail saved address belongs to the actual profile the parent effect returned, in that profile's Tenant. */
export const resolveSymmyRetailSavedAddressFromProfile = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddSavedRetailAddressFromProfileEffect' }>,
  profile: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'RetailProfileEnsured' }>,
): Option.Option<ResolvedSavedAddress> =>
  profile.partyRef.tenantId === profile.profileRef.tenantId
    ? Option.some(commerceOnlyAddress(intent, { kind: 'RETAIL', profileRef: profile.profileRef }))
    : Option.none();

/** A Counterparty saved address needs the profile and the counterparty of one Tenant and of one onboarding. */
export const resolveSymmyCounterpartySavedAddressFromProfile = (
  intent: Extract<SymmyPartyCommerceIntent, { readonly _tag: 'AddSavedCounterpartyAddressFromProfileEffect' }>,
  profile: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'CounterpartyProfileCreated' }>,
  counterparty: Extract<SymmyPartyCommerceOwnerReceipt, { readonly _tag: 'CounterpartyCustomerOnboarded' }>,
): Option.Option<ResolvedSavedAddress> =>
  profile.counterpartyRef.resourceId === counterparty.counterpartyRef.resourceId &&
  profile.counterpartyRef.tenantId === counterparty.counterpartyRef.tenantId &&
  profile.profileRef.tenantId === counterparty.counterpartyRef.tenantId
    ? Option.some(
        commerceOnlyAddress(intent, {
          counterpartyRef: counterparty.counterpartyRef,
          kind: 'COUNTERPARTY',
          profileRef: profile.profileRef,
        }),
      )
    : Option.none();
