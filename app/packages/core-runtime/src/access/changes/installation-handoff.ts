import { Effect } from 'effect';

import type { CoreTransaction } from '../../db/types.ts';
import { lockReleases, readReleaseHistory, writeChangeItem } from './persistence/drizzle-store.ts';
import { readReleaseTenant } from './persistence/publication-store.ts';
import { owedItemsOf } from './release-publication.ts';

const leaveIncomplete = (tenantId: string) => (error: { readonly reason: string }) =>
  Effect.logWarning('Novinky stay incomplete until the publication is repeated', {
    reason: error.reason,
    tenantId,
  });

/**
 * Records, in the installing transaction, the Novinky items the Tenant is now owed: a release published
 * while a module was absent offered nothing of it. When the stored history cannot say what is owed, the
 * installation still happens and the list stays explicitly incomplete, as after a failed publication
 * handoff. A database failure fails the installing transaction.
 */
export const recordInstallationHandoff = Effect.fn('AccessChanges.recordInstallationHandoff')(
  function* recordInstallationHandoffEffect(transaction: Pick<CoreTransaction, 'insert' | 'select'>, tenantId: string) {
    yield* Effect.gen(function* handOffInstalledModules() {
      // A publication that does not yet see this installation then waits for it to commit.
      yield* lockReleases(transaction, 'shared');
      const releases = yield* readReleaseHistory(transaction);
      if (releases.length === 0) {
        return;
      }
      const items = yield* owedItemsOf(tenantId, yield* readReleaseTenant(transaction, tenantId), releases);
      yield* Effect.forEach(items, (item) => writeChangeItem(transaction, item), { concurrency: 1, discard: true });
    }).pipe(
      Effect.catchTags({
        AccessCatalogReleaseError: leaveIncomplete(tenantId),
        AccessChangesStoreConflictError: leaveIncomplete(tenantId),
        AccessChangesStoreUnavailableError: leaveIncomplete(tenantId),
      }),
    );
  },
);
