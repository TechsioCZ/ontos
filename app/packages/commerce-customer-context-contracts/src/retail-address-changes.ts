/**
 * The consumer view of the Retail saved address Actions a channel forwards: the Commerce-only subset of each owner
 * payload, the committed result and the declared problems. Source assertions, transitions and proposals are not part
 * of this view. The owner asserts that its own schemas conform to these.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { ownerActionProblems } from './owner-problems.ts';
import {
  PostalAddressViewSchema,
  RetailAddressBookProfileViewSchema,
  SavedAddressDefaultsViewSchema,
  SavedAddressPurposeViewSchema,
  SavedAddressPurposesViewSchema,
  SavedAddressViewRefSchema,
  SavedAddressViewSchema,
} from './retail-address-book.ts';

const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const defaultsRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));
const commerceOnlyOrigin = Schema.Struct({
  kind: Schema.Literal('COMMERCE_ONLY'),
  postalAddress: PostalAddressViewSchema,
});
const profile = RetailAddressBookProfileViewSchema;

export const AddSavedAddressViewRequestSchema = Schema.Struct({
  label: Schema.optionalKey(label),
  origin: commerceOnlyOrigin,
  profile,
  purposes: SavedAddressPurposesViewSchema,
  reason,
});
export const UpdateSavedAddressViewRequestSchema = Schema.Struct({
  expectedRevision: revision,
  label: Schema.optionalKey(label),
  origin: Schema.optionalKey(commerceOnlyOrigin),
  profile,
  purposes: Schema.optionalKey(SavedAddressPurposesViewSchema),
  reason,
  savedAddressRef: SavedAddressViewRefSchema,
});
export const RemoveSavedAddressViewRequestSchema = Schema.Struct({
  expectedRevision: revision,
  profile,
  reason,
  savedAddressRef: SavedAddressViewRefSchema,
});
export const SetAddressDefaultViewRequestSchema = Schema.Struct({
  expectedDefaultsRevision: defaultsRevision,
  profile,
  reason,
  savedAddressRef: SavedAddressViewRefSchema,
});
export const ClearAddressDefaultViewRequestSchema = Schema.Struct({
  expectedDefaultsRevision: defaultsRevision,
  profile,
  reason,
});

export type AddSavedAddressViewRequest = typeof AddSavedAddressViewRequestSchema.Type;
export type UpdateSavedAddressViewRequest = typeof UpdateSavedAddressViewRequestSchema.Type;
export type RemoveSavedAddressViewRequest = typeof RemoveSavedAddressViewRequestSchema.Type;
export type SetAddressDefaultViewRequest = typeof SetAddressDefaultViewRequestSchema.Type;
export type ClearAddressDefaultViewRequest = typeof ClearAddressDefaultViewRequestSchema.Type;

const clearedDefaults = Schema.Array(SavedAddressPurposeViewSchema);

export const AddSavedAddressViewSchema = Schema.Struct({
  address: SavedAddressViewSchema,
  outcome: Schema.Literals(['ADDED', 'REUSED']),
});
export const UpdateSavedAddressViewSchema = Schema.Struct({
  address: SavedAddressViewSchema,
  clearedDefaults,
  outcome: Schema.Literals(['UPDATED', 'UNCHANGED']),
});
export const RemoveSavedAddressViewSchema = Schema.Struct({
  address: SavedAddressViewSchema,
  clearedDefaults,
  outcome: Schema.Literals(['REMOVED', 'ALREADY_REMOVED']),
});
export const SetAddressDefaultViewSchema = Schema.Struct({
  defaults: SavedAddressDefaultsViewSchema,
  outcome: Schema.Literals(['SET', 'UNCHANGED']),
});
export const ClearAddressDefaultViewSchema = Schema.Struct({
  defaults: SavedAddressDefaultsViewSchema,
  outcome: Schema.Literals(['CLEARED', 'ALREADY_CLEAR']),
});

export const SavedAddressActionViewApi = HttpApi.make('SavedAddressActionViewApi')
  .add(
    HttpApiGroup.make('addSavedAddressAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/add-saved-address', {
        error: ownerActionProblems('AddSavedAddress'),
        payload: AddSavedAddressViewRequestSchema,
        success: AddSavedAddressViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('updateSavedAddressAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/update-saved-address', {
        error: ownerActionProblems('UpdateSavedAddress'),
        payload: UpdateSavedAddressViewRequestSchema,
        success: UpdateSavedAddressViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('removeSavedAddressAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/remove-saved-address', {
        error: ownerActionProblems('RemoveSavedAddress'),
        payload: RemoveSavedAddressViewRequestSchema,
        success: RemoveSavedAddressViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('setDefaultBillingAddressAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/set-default-billing-address', {
        error: ownerActionProblems('SetDefaultBillingAddress'),
        payload: SetAddressDefaultViewRequestSchema,
        success: SetAddressDefaultViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('setDefaultDeliveryDestinationAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/set-default-delivery-destination', {
        error: ownerActionProblems('SetDefaultDeliveryDestination'),
        payload: SetAddressDefaultViewRequestSchema,
        success: SetAddressDefaultViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('clearDefaultBillingAddressAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/clear-default-billing-address', {
        error: ownerActionProblems('ClearDefaultBillingAddress'),
        payload: ClearAddressDefaultViewRequestSchema,
        success: ClearAddressDefaultViewSchema,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('clearDefaultDeliveryDestinationAction').add(
      HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/clear-default-delivery-destination', {
        error: ownerActionProblems('ClearDefaultDeliveryDestination'),
        payload: ClearAddressDefaultViewRequestSchema,
        success: ClearAddressDefaultViewSchema,
      }),
    ),
  );
