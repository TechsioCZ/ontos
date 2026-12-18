/**
 * The one release-catalog builder (O1, O67-Q7). It turns the declarations of the approved
 * Composition into the immutable snapshot every role revision is validated against, and it derives the
 * release identity from that content so the same declarations are the same release.
 */
export { approvedCatalogPins, readAccessCatalogArtifact, readApprovedAccessCatalog } from './approval.ts';
export { AccessCatalogReleaseError, AccessCatalogReleaseErrorCodeSchema, releaseRefusal } from './errors.ts';
export type { AccessCatalogReleaseErrorCode } from './errors.ts';
export {
  buildAccessCatalogRelease,
  catalogReleaseDigest,
  catalogReleaseId,
  catalogReleaseLines,
  publishedBeforeFields,
} from './release.ts';
export type { BuildAccessCatalogReleaseInput } from './release.ts';
export {
  ACCESS_CATALOG_ARTIFACT_SCHEMA_VERSION,
  AccessCatalogArtifactSchema,
  AccessCatalogDescriptorSchema,
  AccessCatalogModuleSchema,
  AccessCatalogModulesSchema,
} from './module-schema.ts';
export type { AccessCatalogArtifact, AccessCatalogDescriptorInput, AccessCatalogModuleInput } from './module-schema.ts';
export { stableUuid } from './stable-id.ts';
