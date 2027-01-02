import { EnsureRetailCustomerProfilePayloadSchema } from '@app/commerce-customer-context/api/ensure-retail-customer-profile-action';
import { AddSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/add-saved-address-action';
import { AddContactPointPayloadSchema } from '@app/party-registry/actions/add-contact-point';
import { CreatePartyPayloadSchema } from '@app/party-registry/actions/create-party';
import { SymmyPriceListCodeSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { OfficialIdentifierInputSchema } from '@app/party-registry/domain/identifier-contracts';
import { Result, Schema } from 'effect';

/** PostgreSQL stores no NUL and no unpaired surrogate, so a customer with one could never be saved, however often. */
const isStorable = (text: string) => text.isWellFormed() && !text.includes('\u0000');
const storable = Schema.makeFilter(
  (text: string) => isStorable(text) || 'Text must contain only Unicode scalar values and no NUL',
  { expected: 'only Unicode scalar values and no NUL' },
);
const boundedText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), storable);
/** The names and the label are the owners' own, so what Party or Commerce cannot store is refused here with 400. */
const candidate = CreatePartyPayloadSchema.fields.candidate.fields;
const firstName = candidate.firstName.schema.check(storable);
const lastName = candidate.lastName.schema.check(storable);
const businessName = candidate.businessName.schema.check(storable);
const [ownerAddressLabel] = AddSavedAddressPayloadSchema.fields.label.schema.members;
const addressLabel = ownerAddressLabel.check(storable);
const SymmyCustomerIdSchema = boundedText.pipe(Schema.brand('SymmyCustomerId'));

/** The plan reports unusable ICO values as hints. DIČ remains subject to Party validation. */
const SymmyOfficialIdentifierSchema = Schema.Struct({
  type: Schema.Literals(['ICO', 'CZ_DIC']),
  value: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100), storable),
}).check(
  Schema.makeFilter(
    ({ type, value }) =>
      type === 'ICO' ||
      Result.isSuccess(Schema.decodeUnknownResult(OfficialIdentifierInputSchema)({ identifierType: type, value }))
        ? undefined
        : `invalid ${type} value`,
    { expected: 'a valid CZ_DIC value' },
  ),
);

/** Email and phone are the Party owner's own contact point inputs, so the rules cannot drift. */
const [EmailContactSchema, PhoneContactSchema] = AddContactPointPayloadSchema.fields.contactPoint.members;
/** The postal address is the Commerce owner's own Commerce-only address. */
const [PostalAddressSchema] = AddSavedAddressPayloadSchema.fields.origin.members[1].fields.postalAddress.schema.members;
/** A Commerce-only saved address. Name, company and phone per address do not exist. */
const SymmyAddressSchema = Schema.Struct({
  label: Schema.optionalKey(addressLabel),
  postalAddress: PostalAddressSchema.check(
    Schema.makeFilter(
      (address) =>
        Object.values(address).every((line) => line === undefined || isStorable(line)) ||
        'Address lines must contain only Unicode scalar values and no NUL',
      { expected: 'address lines with only Unicode scalar values and no NUL' },
    ),
  ),
  purposes: Schema.Array(Schema.Literals(['BILLING', 'DELIVERY'])).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2),
    Schema.makeFilter(
      (purposes) => (new Set(purposes).size === purposes.length ? undefined : 'Address purposes must be unique'),
      { expected: 'unique address purposes' },
    ),
  ),
});

const shared = {
  addresses: Schema.optionalKey(Schema.Array(SymmyAddressSchema).check(Schema.isMaxLength(10))),
  contacts: Schema.optionalKey(
    Schema.Array(Schema.Union([EmailContactSchema, PhoneContactSchema])).check(
      Schema.isMaxLength(10),
      Schema.makeFilter(
        (contacts) =>
          contacts.filter((contact) => contact.type === 'EMAIL' && contact.usage === 'DOCUMENTS').length > 1
            ? 'A customer has at most one DOCUMENTS e-mail'
            : undefined,
        { expected: 'at most one DOCUMENTS e-mail' },
      ),
    ),
  ),
  customerId: SymmyCustomerIdSchema,
  dealerDiscountBps: EnsureRetailCustomerProfilePayloadSchema.fields.dealerDiscountBps,
  officialIdentifiers: Schema.optionalKey(Schema.Array(SymmyOfficialIdentifierSchema).check(Schema.isMaxLength(20))),
} as const;

/** `kind` decides the owner flow and which name fields exist: the other kind's name fields are unknown. */
const SymmyCustomerSchema = Schema.Union([
  Schema.Struct({
    ...shared,
    firstName,
    kind: Schema.Literal('PERSON'),
    lastName,
  }),
  Schema.Struct({
    ...shared,
    businessName,
    kind: Schema.Literal('ORGANIZATION'),
    priceGroupCode: Schema.optionalKey(
      SymmyPriceListCodeSchema.annotate({
        description:
          'The OntOS list code of the ABRA price class of this organization (firms.price_id). Omit to keep the current one.',
      }),
    ),
    vatPayer: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'ABRA vatpayor for this organization. Omit to keep the current value.' }),
    ),
  }),
]);

/** The public body of `POST /customers/batch`: any number of customers. OntOS cuts a large request into jobs itself. */
export const SymmyCustomersBatchRequestSchema = Schema.Struct({
  customers: Schema.NonEmptyArray(SymmyCustomerSchema),
});
export type SymmyCustomersBatchRequest = typeof SymmyCustomersBatchRequestSchema.Type;
