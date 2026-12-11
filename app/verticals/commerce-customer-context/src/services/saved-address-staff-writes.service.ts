import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import { withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Context, Effect } from 'effect';

import { AddressBookUnavailable } from '../../shared/domain/address-errors.ts';
import type { SavedAddressWritten } from '../persistence/address-persistence.ts';
import type { SavedAddressStaffFacts } from '../persistence/saved-address-staff-search.ts';
import {
  tombstoneSavedAddressStaffIndexEntry,
  upsertSavedAddressStaffIndexEntry,
} from '../search/saved-address.staff-index.ts';
import { savedAddressStaffIndexEntry } from './saved-address-staff-index.service.ts';

/*
 * The live writes of the Saved Address staff unit: adding, updating and removing a Saved Address write its staff
 * entry in the Action's own transaction, from the facts the address routine returned (an active address is upserted,
 * a removed one tombstoned). A refused staff write fails the Action, so the address and its entry commit or roll
 * back together.
 */

const logRefusal = (failure: CoreSearchStaffWriteFailure | { readonly _tag: string }) =>
  Effect.logWarning('A Saved Address staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
  );

const writeEntry = (
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  facts: SavedAddressStaffFacts,
) =>
  facts.lifecycle === 'ACTIVE'
    ? withStaffWriterOf(transaction, upsertSavedAddressStaffIndexEntry(savedAddressStaffIndexEntry(facts), scope))
    : withStaffWriterOf(
        transaction,
        tombstoneSavedAddressStaffIndexEntry(
          facts.saved_address_id,
          String(facts.revision),
          facts.legal_entity_id,
          scope,
        ),
      );

/**
 * What the address Actions do with every Saved Address they change: write its staff entry in the same transaction,
 * on the staff writers the Action runtime provides.
 */
export const savedAddressStaffWrites = Effect.fn('SavedAddressStaffIndex.actionWrites')(
  function* savedAddressStaffWrites(
    transaction: CoreSearchStaffWriterTransaction,
    scope: OperationalScope,
  ): Effect.fn.Return<SavedAddressWritten, never, CoreSearchStaffWriters> {
    const writers = yield* CoreSearchStaffWriters;
    return (facts) =>
      writeEntry(transaction, scope, facts).pipe(
        Effect.asVoid,
        Effect.tapError(logRefusal),
        Effect.mapError(
          (failure) =>
            new AddressBookUnavailable({
              code: 'address_book_unavailable',
              dependency: `commerce.customer-context.staff-search:${failure._tag}`,
              retryable: true,
            }),
        ),
        Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
      );
  },
);
