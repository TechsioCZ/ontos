import { SetCustomerProfileNotePayloadSchema } from '@app/commerce-customer-context/actions/set-customer-profile-note';
import { AddSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/add-saved-address-action';
import { OfficialIdentifierInputSchema } from '@app/party-registry/domain/identifier-contracts';
import { AddContactPointPayloadSchema, CreatePartyPayloadSchema } from '@app/party-registry/api';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

/** An item holds at most thirty-two effects. */
const SYMMY_CUSTOMER_MAX_EFFECTS = 32;

/**
 * What every Symmy customer write states about itself. The caller never supplies these values: they are the values
 * the conformance fixtures proved against the owners, named once and owned by the Symmy integration.
 */
export const SYMMY_CUSTOMER_EVIDENCE_REF = 'SYMMY_EXPLICIT_CLIENT_RECORD';
export const SYMMY_CUSTOMER_PERSON_STATEMENT =
  'The Symmy customer record explicitly asserts this named concrete person';
export const SYMMY_CUSTOMER_SOURCE_REVISION_STEM = 'symmy-customer-revision';
export const SYMMY_ADDRESS_REASON = 'Qualified Symmy source explicitly imports this postal address';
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
 * The text whose digest names the source occurrence of one plan item: one request key and one item key are one
 * observation of one record. It is exported so a conformance fixture can name the occurrence before it submits.
 */
export const symmyCustomerOccurrenceSeed = (idempotencyKey: string, itemKey: string): string =>
  `occurrence\u0000${idempotencyKey}\u0000${itemKey}`;

/** The effect of the customer item that creates or matches the Party of the customer. */
export const SYMMY_CUSTOMER_PARTY_EFFECT_KEY = 'party-create';
export const SYMMY_CUSTOMER_NAMES_EFFECT_KEY = 'party-names';
export const SYMMY_CUSTOMER_DIC_EFFECT_KEY = 'party-dic';

/**
 * The name update and the DIC change are further uses of the customer's observation. Party refuses a create and
 * another write that cite one occurrence, so each cites an occurrence derived from the one of the item.
 */
export const symmyCustomerNamesOccurrence = (occurrenceId: string): string => `${occurrenceId}:names`;
export const symmyCustomerDicOccurrence = (occurrenceId: string): string => `${occurrenceId}:dic`;

/** The text whose digest names the source record of a customer id the owners cannot take as it is. */
export { symmyCustomerRecordSeed } from '@app/shared-contracts/symmy';

/**
 * The text whose digest scopes the contact and address records of one customer. One Party or profile can serve two
 * ERP customers of one source, so a record id names its customer and nobody else's record is ever changed or ended.
 */
export const symmyCustomerChildSeed = (customerRecordId: string): string => `customer-child\u0000${customerRecordId}`;

type ContactSlot = Pick<SymmyCustomerContact, 'type'> & { readonly usage?: string | undefined };
/** The record ids of one customer's contacts start so; `customerDigest` is the digest of its child seed. */
export const symmyCustomerContactRecordPrefix = (customerDigest: string): string => `symmy-contact:${customerDigest}:`;
/** The stable record of one contact slot: the customer, the kind, the phone usage and the position within them. */
export const symmyCustomerContactRecordId = (customerDigest: string, slot: ContactSlot, ordinal: number): string =>
  `${symmyCustomerContactRecordPrefix(customerDigest)}${slot.type}:${slot.usage ?? 'ANY'}:${ordinal}`;

export const symmyCustomerAddressRecordPrefix = (customerDigest: string): string => `symmy-address:${customerDigest}:`;
/** The stable record of one address slot: the customer, the purposes and the position within them. */
export const symmyCustomerAddressRecordId = (
  customerDigest: string,
  { purposes }: { readonly purposes: readonly string[] },
  ordinal: number,
): string => `${symmyCustomerAddressRecordPrefix(customerDigest)}${[...purposes].toSorted().join('+')}:${ordinal}`;

const [emailContact, phoneContact] = AddContactPointPayloadSchema.fields.contactPoint.members;
const [postalAddress] = AddSavedAddressPayloadSchema.fields.origin.members[1].fields.postalAddress.schema.members;
const candidate = CreatePartyPayloadSchema.fields.candidate.fields;
const personName = candidate.firstName.schema;
const customerId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.makeFilter((id) => id.isWellFormed() || 'Customer IDs must contain only Unicode scalar values'),
);

export const SymmyCustomerAddressSchema = Schema.Struct({
  companyName: AddSavedAddressPayloadSchema.fields.companyName,
  label: Schema.optionalKey(AddSavedAddressPayloadSchema.fields.label.schema),
  phone: AddSavedAddressPayloadSchema.fields.phone,
  postalAddress,
  purposes: AddSavedAddressPayloadSchema.fields.purposes,
  recipientName: AddSavedAddressPayloadSchema.fields.recipientName,
});
export type SymmyCustomerAddress = typeof SymmyCustomerAddressSchema.Type;

export const SymmyCustomerContactSchema = Schema.Union([emailContact, phoneContact]);
export type SymmyCustomerContact = typeof SymmyCustomerContactSchema.Type;

const shared = {
  addresses: Schema.Array(SymmyCustomerAddressSchema).check(Schema.isMaxLength(10)),
  contacts: Schema.Array(SymmyCustomerContactSchema).check(Schema.isMaxLength(10)),
  customerId,
  /** Internal text about the customer; a row without one states that there is none. */
  note: SetCustomerProfileNotePayloadSchema.fields.note,
  officialIdentifiers: Schema.Array(OfficialIdentifierInputSchema).check(Schema.isMaxLength(20)),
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
    vatPayer: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    ...shared,
    businessName: candidate.businessName.schema,
    kind: Schema.Literal('ORGANIZATION'),
    vatPayer: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type SymmyCustomerRow = typeof SymmyCustomerRowSchema.Type;

interface SizedCustomer {
  readonly addresses?: readonly unknown[] | undefined;
  readonly contacts?: readonly unknown[] | undefined;
  readonly kind: 'PERSON' | 'ORGANIZATION';
  readonly vatPayer?: boolean;
}

/**
 * What a customer needs in a plan: the Party and its profile (an organization also its counterparty role), one add
 * per contact and one add per address. The Party binds one source record to one contact point and Commerce binds
 * one source record to one address of a profile, so each contact and each address is an item of its own with a
 * source record derived from the customer and the contact or the address.
 */
export const symmyCustomerPlanSize = ({ addresses, contacts, kind, vatPayer }: SizedCustomer) => {
  const addressCount = addresses?.length ?? 0;
  return {
    // At most: the Party, its name update and DIC change, its profile and note and, for an organization, its
    // counterparty role, company ICO and any stated VAT status.
    effects: (kind === 'PERSON' ? 5 : 7) + (vatPayer === undefined ? 0 : 1) + (contacts?.length ?? 0) + addressCount,
    items: 1 + (contacts?.length ?? 0) + addressCount,
  };
};

/** Why a request cannot be planned, or undefined when it fits one plan. */
export const symmyCustomerBatchLimit = (customers: readonly SizedCustomer[]): string | undefined => {
  const sizes = customers.map(symmyCustomerPlanSize);
  if (sizes.some(({ effects }) => effects > SYMMY_CUSTOMER_MAX_EFFECTS)) {
    return `A customer needs at most ${SYMMY_CUSTOMER_MAX_EFFECTS} owner effects`;
  }
  return sizes.reduce((total, { items }) => total + items, 0) > SYMMY_BATCH_MAX_PLAN_ITEMS
    ? `A request needs at most ${SYMMY_BATCH_MAX_PLAN_ITEMS} plan items: its customers, their contacts and their addresses`
    : undefined;
};

/**
 * The sizes of public customers, whatever their other fields: the plan limit a request body is checked against
 * before it is mapped, so a request no plan can hold is refused at the decoder.
 */
export const SymmyCustomerPlanSizeSchema = Schema.Array(
  Schema.Struct({
    addresses: Schema.Unknown.pipe(Schema.Array, Schema.optionalKey),
    contacts: Schema.Unknown.pipe(Schema.Array, Schema.optionalKey),
    kind: Schema.Literals(['PERSON', 'ORGANIZATION']),
    vatPayer: Schema.optionalKey(Schema.Boolean),
  }),
).check(Schema.makeFilter((customers) => symmyCustomerBatchLimit(customers)));

export const SymmyCustomerRowsSchema = Schema.NonEmptyArray(SymmyCustomerRowSchema).check(
  Schema.makeFilter((customers) => symmyCustomerBatchLimit(customers)),
  // Both rows would be compared with the same current facts and could write different values under one record.
  Schema.makeFilter((customers) =>
    new Set(customers.map((row) => row.customerId)).size === customers.length
      ? undefined
      : 'Two items name the same customer',
  ),
);
export type SymmyCustomerRows = typeof SymmyCustomerRowsSchema.Type;
