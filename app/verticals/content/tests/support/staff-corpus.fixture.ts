import type { makeCoreDatabase } from '@app/core-runtime/db/client';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { Effect } from 'effect';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { contentManifest } from '../../vertical.manifest.ts';

type AdministratorDatabase = Effect.Success<ReturnType<typeof makeCoreDatabase>>;

/** Content's staff search registrations exactly as the deployment contract publishes them. */
const registrations = projectOntosStaffSearchRegistrations(contentManifest) ?? [];

/** The staff writers the Content host binds: Content's writer module key and its own registrations. */
export const contentStaffWritersLive = CoreSearchStaffWritersLive({
  registrations,
  writerModuleKey: contentManifest.module.id,
});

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
        moduleKey: contentManifest.module.id,
        registrations,
        tenantId,
      }),
    )
    .pipe(Effect.orDie);
