import type { OperationalScope } from '@app/core-runtime';
import type { CoreSearchStaffEntryWriteInput } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { upsertInventoryReservationStaffIndexEntry } from '../../src/search/inventory-reservation.staff-index.ts';
import { inventoryReservationStaffIndexEntry } from '../../src/services/inventory-staff-index.service.ts';

/*
 * The Inventory Reservation staff entry: a reservation names no company, its accepted order (or, before an order is
 * accepted, its source order or commitment attempt) is the title, and its lifecycle step is its version.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const scope: OperationalScope = {
  authContextRef: 'job:inventory-staff-index-test',
  authMethod: 'system',
  correlationId: 'inventory-staff-index-test',
  principalId: tenantId,
  tenantId,
};

const recordingWriter = (writes: CoreSearchStaffEntryWriteInput[]) =>
  Effect.provideService(CoreSearchStaffWriter, {
    alias: () => Effect.die('no staff alias is written here'),
    changeEpoch: () => Effect.die('the entry test changes no epoch'),
    write: (write: CoreSearchStaffEntryWriteInput) =>
      Effect.sync(() => {
        writes.push(write);
        return { applied: true };
      }),
  });

describe('Inventory Reservation staff entry', () => {
  it.effect('a committed reservation is found by its accepted order and source codes, in no company', () =>
    Effect.gen(function* committedReservation() {
      const writes: CoreSearchStaffEntryWriteInput[] = [];
      const entry = inventoryReservationStaffIndexEntry({
        acceptedOrderId: 'ORD-2026-0042',
        attemptId: 'attempt-1',
        lifecycleMeaning: 'COMMITTED_OBLIGATION',
        obligationId: '20000000-0000-4000-8000-000000000001',
        sourceObligationId: null,
        sourceOrderId: 'ERP-77',
      });
      expect(entry).toMatchObject({ title: 'ORD-2026-0042', version: '2' });
      yield* upsertInventoryReservationStaffIndexEntry(entry, scope).pipe(recordingWriter(writes));
      const [write] = writes;
      expect(write?.kind).toBe('upsert');
      expect(write !== undefined && 'columns' in write ? write.columns : undefined).toMatchObject({
        listAccess: { recordKey: '20000000-0000-4000-8000-000000000001' },
      });
      expect(write !== undefined && 'columns' in write && 'legalEntityId' in write.columns).toBe(false);
    }),
  );

  it('a provisional reservation is titled by its commitment attempt until an order is accepted', () => {
    const entry = inventoryReservationStaffIndexEntry({
      acceptedOrderId: null,
      attemptId: 'attempt-9',
      lifecycleMeaning: 'PROVISIONAL_RESERVATION',
      obligationId: '20000000-0000-4000-8000-000000000002',
      sourceObligationId: null,
      sourceOrderId: null,
    });
    expect(entry).toMatchObject({ fields: { sourceOrderId: [] }, title: 'attempt-9', version: '1' });
  });
});
