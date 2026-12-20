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

const captureWrites = (entry: ReturnType<typeof savedAddressStaffIndexEntry>) =>
  Effect.gen(function* collectWrites() {
    const writes: CoreSearchStaffEntryWriteInput[] = [];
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
    return writes;
  });

describe('Saved Address staff entry', () => {
  it.effect('is titled by its label, finds its postal address and names its Legal Entity', () =>
    Effect.gen(function* savedAddressEntry() {
      const entry = savedAddressStaffIndexEntry(row);
      expect(entry).toMatchObject({
        fields: { postalAddress: { value: 'Vídeňská 12, 63900, Brno, CZ' } },
        legalEntityId,
        title: 'Sklad Brno',
        version: '3',
      });
      const writes = yield* captureWrites(entry);
      expect(writes).toMatchObject([
        {
          kind: 'upsert',
          structured: {
            fields: [
              { role: 'title', source: { fact: 'address.label' }, text: 'Sklad Brno' },
              {
                role: 'secondary',
                source: { fact: 'address.origin.postalAddress' },
                text: 'Vídeňská 12, 63900, Brno, CZ',
              },
            ],
          },
          title: 'Sklad Brno',
        },
      ]);
    }),
  );

  for (const [description, label] of [
    ['missing', Option.none<string>()],
    ['empty', Option.some('')],
    ['whitespace-only', Option.some('  \t ')],
  ] as const) {
    it.effect(`keeps postal text only in the secondary field for a ${description} label`, () =>
      Effect.gen(function* neutralTitle() {
        const writes = yield* captureWrites(savedAddressStaffIndexEntry({ ...row, label }));
        expect(writes).toMatchObject([
          {
            kind: 'upsert',
            structured: {
              fields: [
                { role: 'title', source: { fact: 'address.label' }, text: 'Saved address' },
                {
                  role: 'secondary',
                  source: { fact: 'address.origin.postalAddress' },
                  text: 'Vídeňská 12, 63900, Brno, CZ',
                },
              ],
            },
            title: expect.any(String),
          },
        ]);
      }),
    );
  }
});
