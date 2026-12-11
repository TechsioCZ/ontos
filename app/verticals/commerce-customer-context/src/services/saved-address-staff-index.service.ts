import { Option } from 'effect';

import type { SavedAddressStaffFacts } from '../persistence/saved-address-staff-search.ts';
import type { SavedAddressStaffIndexEntry } from '../search/saved-address.staff-index.ts';

/*
 * The Saved Address unit (`commerce.customer-context.saved-address`) of the OntOS Search staff corpus. A Saved
 * Address is decided under the staff detail read `commerce.customer-context.saved-address.read` of the selected Legal
 * Entity, whose personal-data field group governs both indexed texts: the label (title and hit title) and the postal
 * address (secondary). Its visibility also depends on the address-book profile's own grants (the Counterparty's
 * address-book grant or the Retail Portal profile's binding), which Core Access does not evaluate, so the unit is
 * owner-checked: the batched staff visibility read admits each candidate by the same owner rule as the detail read,
 * and admits only an address that is still active, so a removed address never leaves the server. The first build
 * indexes the module's addresses; the address Actions write each entry in their own transaction
 * (`saved-address-staff-writes.service.ts`).
 */

/** The address texts are shown to every caller the detail read and its personal-data field group admit. */
const SHOWN = { display: true, match: true } as const;

/** The postal address of a Saved Address as one text, when it has one. */
const postalAddressText = (row: SavedAddressStaffFacts): string =>
  [row.address_line_1, row.postal_code, row.city, row.country_code]
    .flatMap(Option.toArray)
    .filter((part) => part !== '')
    .join(', ');

/** The hit title of a Saved Address: its label, its postal address, or the kind of entry it is. */
const savedAddressTitle = (row: SavedAddressStaffFacts): string => {
  const postal = postalAddressText(row);
  return Option.getOrElse(row.label, () => (postal === '' ? 'Saved address' : postal));
};

/** The staff entry of one active Saved Address, from a staff read's row or the facts of the write that changed it. */
export const savedAddressStaffIndexEntry = (row: SavedAddressStaffFacts): SavedAddressStaffIndexEntry => {
  const postal = postalAddressText(row);
  const title = savedAddressTitle(row);
  return {
    fields: {
      label: { grants: SHOWN, value: title },
      postalAddress: postal === '' ? undefined : { grants: SHOWN, value: postal },
    },
    legalEntityId: row.legal_entity_id,
    listAccess: { recordKey: row.saved_address_id },
    resourceId: row.saved_address_id,
    title,
    version: String(row.revision),
  };
};
