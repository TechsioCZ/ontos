import type { OperationalScope } from '@app/core-runtime';
import type { CoreSearchStaffEntryWriteInput } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { Effect, Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { upsertSavedAddressStaffIndexEntry } from '../../src/search/saved-address.staff-index.ts';
import { savedAddressStaffIndexEntry } from '../../src/services/saved-address-staff-index.service.ts';

/*
 * The Saved Address staff entry: its label is the title, its postal address the secondary text, both personal data
 * the detail read gates, and the entry names the address's own Legal Entity.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const scope: OperationalScope = {
  authContextRef: 'job:saved-address-staff-index-test',
  authMethod: 'system',
  correlationId: 'saved-address-staff-index-test',
  principalId: tenantId,
  tenantId,
};
const row = {
  address_line_1: Option.some('Vídeňská 12'),
  city: Option.some('Brno'),
  counterparty_resource_id: Option.some('40000000-0000-4000-8000-000000000001'),
  country_code: Option.some('CZ'),
  customer_profile_id: '50000000-0000-4000-8000-000000000001',
  label: Option.some('Sklad Brno'),
  legal_entity_id: legalEntityId,
  lifecycle: 'ACTIVE' as const,
  postal_code: Option.some('63900'),
  profile_kind: 'COUNTERPARTY' as const,
  revision: 3,
  saved_address_id: '60000000-0000-4000-8000-000000000001',
};

describe('Saved Address staff entry', () => {
  it.effect('is titled by its label, finds its postal address and names its Legal Entity', () =>
    Effect.gen(function* savedAddressEntry() {
      const writes: CoreSearchStaffEntryWriteInput[] = [];
      const entry = savedAddressStaffIndexEntry(row);
      expect(entry).toMatchObject({
        fields: { postalAddress: { value: 'Vídeňská 12, 63900, Brno, CZ' } },
        legalEntityId,
        title: 'Sklad Brno',
        version: '3',
      });
      yield* upsertSavedAddressStaffIndexEntry(entry, scope).pipe(
        Effect.provideService(CoreSearchStaffWriter, {
          alias: () => Effect.die('no staff alias is written here'),
          changeEpoch: () => Effect.die('the entry test changes no epoch'),
          write: (write: CoreSearchStaffEntryWriteInput) =>
            Effect.sync(() => {
              writes.push(write);
              return { applied: true };
            }),
        }),
      );
      expect(writes.map(({ kind }) => kind)).toEqual(['upsert']);
    }),
  );

  it('an address without a label is titled by its postal address', () => {
    expect(savedAddressStaffIndexEntry({ ...row, label: Option.none() }).title).toBe('Vídeňská 12, 63900, Brno, CZ');
  });
});
