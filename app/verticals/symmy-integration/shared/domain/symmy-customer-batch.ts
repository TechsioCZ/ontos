import { EnsureRetailCustomerProfilePayloadSchema } from '@app/commerce-customer-context/api/ensure-retail-customer-profile-action';
import { AddSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/add-saved-address-action';
import { OfficialIdentifierInputSchema } from '@app/party-registry/domain/identifier-contracts';
import { AddContactPointPayloadSchema, CreatePartyPayloadSchema } from '@app/party-registry/api';
import { Schema } from 'effect';

import { SymmyPriceListCodeSchema } from './symmy-price-list-batch.ts';

/**
 * What every Symmy customer write states about itself. The caller never supplies these values: they are the values
 * the conformance fixtures proved against the owners, named once and owned by the Symmy integration.
 */
export const SYMMY_CUSTOMER_EVIDENCE_REF = 'SYMMY_EXPLICIT_CLIENT_RECORD';
export const SYMMY_CUSTOMER_PERSON_STATEMENT =
  'The Symmy customer record explicitly asserts this named concrete person';
export const SYMMY_CUSTOMER_SOURCE_REVISION_STEM = 'symmy-customer-revision';
export const SYMMY_ADDRESS_REASON = 'Qualified Symmy source explicitly imports this postal address';
export const SYMMY_ADDRESS_SOURCE_REVISION = 'symmy-address-revision-1';
export const SYMMY_ADDRESS_SOURCE_ORDER = 1;
/** The placeholder the owner replaces with the actual effect id when it pins the plan. */
export const SYMMY_EFFECT_ASSIGNED_AT_ADMISSION = 'SYMMY_ASSIGNED_AT_ADMISSION';
export const SYMMY_CONTACT_PROVENANCE = {
  authoritative: false,
  method: 'PROVIDER_OBSERVATION',
  source: 'EXTERNAL_EVIDENCE',
} as const;
export const SYMMY_COUNTERPARTY_PROVENANCE_METHOD = 'APPROVED_COMMERCIAL_RELATIONSHIP';
export const SYMMY_CUSTOMER_EVIDENCE_METHOD = 'APPROVED_PURCHASING_RELATIONSHIP';
/**
 * A person's customer relationship is asserted by the Symmy record itself, never as organization business context.
 * Its reasons deliberately differ from the organization-business literals in Party Registry, which route a company's
 * onboarding through the organization-business Privacy check.
 */
export const SYMMY_PERSON_COUNTERPARTY_CONTEXT_REASON =
  'The explicit Symmy customer record asserts a counterparty context for this person.';
export const SYMMY_PERSON_CUSTOMER_ROLE_REASON = 'The explicit Symmy customer record asserts the CUSTOMER role.';

/**
 * The text whose digest names the source occurrence of one plan item: one request key and one item key are one
 * observation of one record. It is exported so a conformance fixture can name the occurrence before it submits.
 */
export const symmyCustomerOccurrenceSeed = (idempotencyKey: string, itemKey: string): string =>
  `occurrence\u0000${idempotencyKey}\u0000${itemKey}`;

/** The text whose digest names the source record of a customer id the owners cannot take as it is. */
export { symmyCustomerRecordSeed } from '@app/shared-contracts/symmy';

/**
 * The text whose digest names the source record of one saved address of one customer. A saved address binds one
 * source record to one address of a profile, so the record is the customer, the label, the postal address and the
 * purposes: the same address of the same customer is always the same record.
 */
export const symmyCustomerAddressRecordSeed = (
  customerRecordId: string,
  { label, postalAddress, purposes }: Pick<SymmyCustomerAddress, 'label' | 'postalAddress' | 'purposes'>,
): string =>
  [
    'address-record',
    customerRecordId,
    label ?? '',
    postalAddress.addressLine1,
    postalAddress.addressLine2 ?? '',
    postalAddress.city,
    postalAddress.postalCode,
    postalAddress.region ?? '',
    postalAddress.countryCode,
    [...purposes].toSorted().join(','),
  ]
    .map((part) => `${part.length}:${part}`)
    .join('');

/**
 * The text whose digest names the source record of one contact point of one customer. The Party owner binds one
 * contact point to a source record, so a contact point is a source record of its own, named by the customer and
 * the contact: the same contact point of the same customer is always the same record.
 */
export const symmyCustomerContactRecordSeed = (
  customerRecordId: string,
  contact: SymmyCustomerRow['contacts'][number],
): string =>
  [
    'contact-record',
    customerRecordId,
    contact.type,
    contact.value,
    contact.type === 'PHONE' ? (contact.countryCode ?? '') : '',
    contact.type === 'PHONE' ? (contact.extension ?? '') : '',
    contact.preferred ? 'preferred' : 'regular',
    // Only when stated, so the records of contacts imported without a usage keep their names.
    ...(contact.type === 'EMAIL' && contact.usage !== undefined ? [contact.usage] : []),
  ]
    .map((part) => `${part.length}:${part}`)
    .join('');

const [emailContact, phoneContact] = AddContactPointPayloadSchema.fields.contactPoint.members;
const [postalAddress] = AddSavedAddressPayloadSchema.fields.origin.members[1].fields.postalAddress.schema.members;
const candidate = CreatePartyPayloadSchema.fields.candidate.fields;
const personName = candidate.firstName.schema;
const customerId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.makeFilter((id) => id.isWellFormed() || 'Customer IDs must contain only Unicode scalar values'),
);

const SymmyCustomerAddressSchema = Schema.Struct({
  label: Schema.optionalKey(AddSavedAddressPayloadSchema.fields.label.schema),
  postalAddress,
  purposes: AddSavedAddressPayloadSchema.fields.purposes,
});
export type SymmyCustomerAddress = typeof SymmyCustomerAddressSchema.Type;

const shared = {
  addresses: Schema.Array(SymmyCustomerAddressSchema).check(Schema.isMaxLength(10)),
  contacts: Schema.Array(Schema.Union([emailContact, phoneContact])).check(Schema.isMaxLength(10)),
  customerId,
  dealerDiscountBps: EnsureRetailCustomerProfilePayloadSchema.fields.dealerDiscountBps,
  officialIdentifiers: Schema.Array(
    Schema.Union([
      OfficialIdentifierInputSchema,
      Schema.Struct({
        identifierType: Schema.Literal('ICO'),
        namespace: Schema.optionalKey(Schema.Never),
        value: OfficialIdentifierInputSchema.fields.value,
      }),
    ]),
  ).check(Schema.isMaxLength(20)),
} as const;

/**
 * One public customer as the owner admission receives it. `kind` decides the owner flow and the name fields; the
 * route enrollment and the admission supply every owner fact the body lacks.
 */
export const SymmyCustomerRowSchema = Schema.Union([
  Schema.Struct({
    ...shared,
    firstName: personName,
    kind: Schema.Literal('PERSON'),
    lastName: candidate.lastName.schema,
    priceGroupCode: Schema.optionalKey(Schema.Never),
    vatPayer: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    ...shared,
    businessName: candidate.businessName.schema,
    kind: Schema.Literal('ORGANIZATION'),
    /** The list code of the company's price class. Its profile is assigned to that price group. */
    priceGroupCode: Schema.optionalKey(SymmyPriceListCodeSchema),
    vatPayer: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type SymmyCustomerRow = typeof SymmyCustomerRowSchema.Type;

interface SizedCustomer {
  readonly addresses?: readonly unknown[] | undefined;
  readonly contacts?: readonly unknown[] | undefined;
  readonly kind: 'PERSON' | 'ORGANIZATION';
  readonly priceGroupCode?: string;
  readonly vatPayer?: boolean;
}

/**
 * What a customer needs in a plan: the Party and its profile (an organization also its counterparty role and a
 * separately authorized name-update occurrence), one add per contact and one add per address. The Party binds one source record to one contact point and Commerce binds
 * one source record to one address of a profile, so each contact and each address is an item of its own with a
 * source record derived from the customer and the contact or the address.
 */
export const symmyCustomerPlanSize = ({ addresses, contacts, kind, priceGroupCode, vatPayer }: SizedCustomer) => {
  const addressCount = addresses?.length ?? 0;
  return {
    effects:
      (kind === 'PERSON' ? 2 : 4) +
      (vatPayer === undefined ? 0 : 1) +
      (priceGroupCode === undefined ? 0 : 1) +
      (contacts?.length ?? 0) +
      addressCount,
    items: (kind === 'PERSON' ? 1 : 2) + (contacts?.length ?? 0) + addressCount,
  };
};

/** The customers of one request, however many: OntOS cuts them into jobs itself (`symmyAdmissionUnits`). */
export const SymmyCustomerRowsSchema = Schema.NonEmptyArray(SymmyCustomerRowSchema);
export type SymmyCustomerRows = typeof SymmyCustomerRowsSchema.Type;
