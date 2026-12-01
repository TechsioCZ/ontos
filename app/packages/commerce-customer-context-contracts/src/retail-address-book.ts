/**
 * The consumer view of the saved address owner: references, the address facts a customer sees and the reads about a
 * Retail profile the caller is bound to or a Counterparty purchasing profile it holds access to. Party and contact point references, source revisions and evidence stay
 * with the owner. The owner asserts that its own schemas conform to these.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { CounterpartyPurchasingProfileViewRefSchema, CounterpartyViewRefSchema } from './counterparty-refs.ts';
import { ownerReadProblems } from './owner-problems.ts';

// Branded identifiers, published as the plain strings the consumer view is read and written with.
const resourceId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('ResourceId')),
);
const tenantId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const defaultsRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const customerContextRef = <const Type extends string>(resourceType: Type) =>
  Schema.Struct({
    moduleId: Schema.Literal('commerce.customer-context'),
    resourceId,
    resourceType: Schema.Literal(resourceType),
    tenantId,
  });

export const RetailCustomerProfileViewRefSchema = customerContextRef(
  'commerce.customer-context.retail-customer-profile',
);
export const SavedAddressViewRefSchema = customerContextRef('commerce.customer-context.saved-address');

export const RetailAddressBookProfileViewSchema = Schema.Struct({
  kind: Schema.Literal('RETAIL'),
  profileRef: RetailCustomerProfileViewRefSchema,
});

export const CounterpartyAddressBookProfileViewSchema = Schema.Struct({
  counterpartyRef: CounterpartyViewRefSchema,
  kind: Schema.Literal('COUNTERPARTY'),
  profileRef: CounterpartyPurchasingProfileViewRefSchema,
});

export const AddressBookProfileViewSchema = Schema.Union([
  RetailAddressBookProfileViewSchema,
  CounterpartyAddressBookProfileViewSchema,
]);
export type AddressBookProfileView = typeof AddressBookProfileViewSchema.Type;

export const PostalAddressViewSchema = Schema.Struct({
  addressLine1: text,
  addressLine2: Schema.optionalKey(text),
  city: text,
  countryCode: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
  postalCode: text,
  region: Schema.optionalKey(text),
});
export type PostalAddressView = typeof PostalAddressViewSchema.Type;

export const SavedAddressPurposeViewSchema = Schema.Literals(['BILLING', 'DELIVERY']);
export const SavedAddressPurposesViewSchema = Schema.Array(SavedAddressPurposeViewSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2),
);

export const SavedAddressViewSchema = Schema.Struct({
  label: Schema.optionalKey(text),
  origin: Schema.Struct({
    kind: Schema.Literals(['PARTY_BACKED', 'COMMERCE_ONLY']),
    postalAddress: Schema.optionalKey(PostalAddressViewSchema),
  }),
  purposes: SavedAddressPurposesViewSchema,
  revision,
  savedAddressRef: Schema.Struct({ resourceId }),
});
export type SavedAddressView = typeof SavedAddressViewSchema.Type;

export const SavedAddressDefaultsViewSchema = Schema.Struct({
  billing: Schema.optionalKey(Schema.Struct({ resourceId })),
  delivery: Schema.optionalKey(Schema.Struct({ resourceId })),
  revision: defaultsRevision,
});
export type SavedAddressDefaultsView = typeof SavedAddressDefaultsViewSchema.Type;

export const SavedAddressListViewRequestSchema = Schema.Struct({ profile: AddressBookProfileViewSchema });
export const SavedAddressListViewSchema = Schema.Struct({ addresses: Schema.Array(SavedAddressViewSchema) });
export const SavedAddressDetailViewRequestSchema = Schema.Struct({
  profile: AddressBookProfileViewSchema,
  savedAddressRef: SavedAddressViewRefSchema,
});
export const SavedAddressDetailViewSchema = Schema.Struct({ address: SavedAddressViewSchema });
export const SavedAddressDefaultsViewRequestSchema = Schema.Struct({ profile: AddressBookProfileViewSchema });
export const SavedAddressDefaultsAnswerViewSchema = Schema.Struct({ defaults: SavedAddressDefaultsViewSchema });

export type SavedAddressListViewRequest = typeof SavedAddressListViewRequestSchema.Type;
export type SavedAddressDetailViewRequest = typeof SavedAddressDetailViewRequestSchema.Type;
export type SavedAddressDefaultsViewRequest = typeof SavedAddressDefaultsViewRequestSchema.Type;

export const SavedAddressReadApi = HttpApi.make('SavedAddressReadApi')
  .add(
    HttpApiGroup.make('savedAddressList').add(
      HttpApiEndpoint.post('execute', '/reads/saved-address-list', {
        error: ownerReadProblems('SavedAddressList'),
        payload: SavedAddressListViewRequestSchema,
        success: SavedAddressListViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('savedAddressDetail').add(
      HttpApiEndpoint.post('execute', '/reads/saved-address-detail', {
        error: ownerReadProblems('SavedAddressDetail'),
        payload: SavedAddressDetailViewRequestSchema,
        success: SavedAddressDetailViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('savedAddressDefaults').add(
      HttpApiEndpoint.post('execute', '/reads/saved-address-defaults', {
        error: ownerReadProblems('SavedAddressDefaults'),
        payload: SavedAddressDefaultsViewRequestSchema,
        success: SavedAddressDefaultsAnswerViewSchema,
      }),
    ),
  );
