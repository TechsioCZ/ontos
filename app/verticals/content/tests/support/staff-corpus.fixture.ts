import type { makeCoreDatabase } from '@app/core-runtime/db/client';
import { Effect } from 'effect';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { contentManifest } from '../../vertical.manifest.ts';

type AdministratorDatabase = Effect.Success<ReturnType<typeof makeCoreDatabase>>;

/**
 * What Core does when Content is activated for a Tenant (F-8): it provisions the Tenant's OntOS
 * Search staff corpus and the Content units. The live operation fixtures mark Content active
 * without the activation path, so a native suite provisions here, as the administrator, before any
 * Content Action writes its staff entry.
 */
export const provisionContentStaffCorpus = (administrator: AdministratorDatabase, tenantId: string) =>
  administrator.executor
    .transaction((transaction) =>
      provisionOntosSearchStaffCorpus(transaction, {
        registrations: contentManifest.publicSurface.staffSearch,
        tenantId,
      }),
    )
    .pipe(Effect.orDie);
