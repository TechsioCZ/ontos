import { staffOwnerFirstBuildSweep } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect } from 'effect';

import {
  listSavedAddressStaffPage,
  SAVED_ADDRESS_STAFF_SEARCH_MAX_ROWS,
} from '../persistence/saved-address-staff-search.ts';
import type { SavedAddressStaffRow } from '../persistence/saved-address-staff-search.ts';
import {
  backfillSavedAddressStaffIndexEntry,
  savedAddressStaffIndexUnit,
} from '../search/saved-address.staff-index.ts';
import { savedAddressStaffIndexEntry } from './saved-address-staff-index.service.ts';

/*
 * The read side of the Saved Address staff unit, kept out of the address Actions (and so out of the outbox worker):
 * its first build, Legal Entity by Legal Entity. Its staff visibility is the owner-published SQL function
 * `commerce_customer_context.staff_search_visible_saved_addresses`, which Core's page statement calls.
 */

/** The system principal the first build runs as; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';

/** The first build of the Saved Address unit in every Tenant Core provisioned it in, Legal Entity by Legal Entity. */
export const SavedAddressStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: SavedAddressStaffRow, rebuildEpoch, scope) =>
    row.lifecycle === 'ACTIVE'
      ? backfillSavedAddressStaffIndexEntry(savedAddressStaffIndexEntry(row), rebuildEpoch, scope)
      : Effect.void,
  companyScoped: true,
  pageSize: SAVED_ADDRESS_STAFF_SEARCH_MAX_ROWS,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: listSavedAddressStaffPage,
  resourceId: (row) => row.saved_address_id,
  unit: savedAddressStaffIndexUnit,
});
