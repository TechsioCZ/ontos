import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvocationError } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import type { CustomerContextAddressRoutineInvoker } from './address-persistence.ts';

/*
 * The Saved Addresses of the selected Legal Entity as OntOS Search sees them (routine
 * `commerce_customer_context.staff_search_saved_addresses`): the address facts the staff entry shows and the
 * address-book profile whose own grants decide each address's staff visibility. Removed addresses are read too, so
 * a removal tombstones the entry.
 */

/** The most Saved Addresses one staff search read names: a first-build page or a visibility question. */
export const SAVED_ADDRESS_STAFF_SEARCH_MAX_ROWS = 200;

export const SavedAddressStaffRowSchema = Schema.Struct({
  address_line_1: Schema.OptionFromNullOr(Schema.String),
  city: Schema.OptionFromNullOr(Schema.String),
  counterparty_resource_id: Schema.OptionFromNullOr(Schema.String),
  country_code: Schema.OptionFromNullOr(Schema.String),
  customer_profile_id: Schema.String,
  label: Schema.OptionFromNullOr(Schema.String),
  legal_entity_id: Schema.String,
  lifecycle: Schema.Literals(['ACTIVE', 'REMOVED']),
  postal_code: Schema.OptionFromNullOr(Schema.String),
  profile_kind: Schema.Literals(['COUNTERPARTY', 'RETAIL']),
  revision: Schema.Int,
  saved_address_id: Schema.String,
});
export type SavedAddressStaffRow = typeof SavedAddressStaffRowSchema.Type;

/** What the staff entry of a Saved Address indexes: its address facts as a write or a staff read left them. */
export type SavedAddressStaffFacts = Pick<
  SavedAddressStaffRow,
  | 'address_line_1'
  | 'city'
  | 'country_code'
  | 'label'
  | 'legal_entity_id'
  | 'lifecycle'
  | 'postal_code'
  | 'revision'
  | 'saved_address_id'
>;

const staffSearchSavedAddressesRoutine = defineScopedRoutine({
  name: 'staff_search_saved_addresses',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text[]' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: SavedAddressStaffRowSchema,
  routineKey: 'address-book.staff-search',
  schema: 'commerce_customer_context',
});

/** At most `limit` Saved Addresses of the selected Legal Entity after `afterSavedAddressId`, in id order. */
export const listSavedAddressStaffPage = (
  transaction: CustomerContextAddressRoutineInvoker,
  afterSavedAddressId: string | undefined,
  limit: number,
) => transaction.invoke(staffSearchSavedAddressesRoutine, [afterSavedAddressId ?? null, null, limit]);

/** The Saved Addresses of the selected Legal Entity among `savedAddressIds`, in id order. */
export const findSavedAddressStaffRows = (
  transaction: CustomerContextAddressRoutineInvoker,
  savedAddressIds: readonly string[],
): Effect.Effect<readonly SavedAddressStaffRow[], ScopedRoutineInvocationError> =>
  savedAddressIds.length === 0
    ? Effect.succeed([])
    : transaction.invoke(staffSearchSavedAddressesRoutine, [
        null,
        [...savedAddressIds],
        Math.min(savedAddressIds.length, SAVED_ADDRESS_STAFF_SEARCH_MAX_ROWS),
      ]);
