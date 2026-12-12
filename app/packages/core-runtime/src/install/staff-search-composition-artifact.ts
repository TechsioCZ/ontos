import { Schema } from 'effect';

import { ModuleKeySchema } from '../access/ids.ts';
import { OntosStaffSearchRegistrationSchema } from '../modules/manifest.ts';
import type { TenantStaffSearchComposition } from '../modules/tenant-module-state-service.ts';

/*
 * The staff search composition a release ships (`topology/staff-search-composition.json`): for each module of the
 * release intent, the staff search registrations its module contract publishes. It is generated from the owners'
 * manifests (`pnpm staff-search:composition`) and checked against them in CI, like the access catalog artifact, so
 * the migrator's release step reads the release's own composition from the artifact without building any module.
 */

/** The shipped document, relative to the workspace root (`app/`). */
export const STAFF_SEARCH_COMPOSITION_ARTIFACT_PATH = 'topology/staff-search-composition.json';

export const StaffSearchCompositionArtifactSchema = Schema.Struct({
  modules: Schema.Array(
    Schema.Struct({
      moduleId: ModuleKeySchema,
      staffSearch: Schema.Array(OntosStaffSearchRegistrationSchema),
    }),
  ),
  schemaVersion: Schema.Literal(1),
});
export type StaffSearchCompositionArtifact = typeof StaffSearchCompositionArtifactSchema.Type;

/** The composition the release step reconciles every Tenant with. */
export const staffSearchCompositionOf = (artifact: StaffSearchCompositionArtifact): TenantStaffSearchComposition => ({
  contracts: artifact.modules.map(({ moduleId, staffSearch }) => ({
    manifest: { module: { id: moduleId }, publicSurface: { staffSearch } },
  })),
});
