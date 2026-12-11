import { Schema } from 'effect';

import { CoreSearchResourceIdSchema, CoreSearchResourceTypeSchema } from '../structured/contracts.ts';
/*
 * The wire contract of an owner's batched staff visibility read (`CoreSearchStaffOwnerVisibility`):
 * OntOS Search asks it once per owning module per Core page, as the searching staff member, which of
 * the page's candidate records of the module's owner-checked units that caller may see. The owner
 * answers by the same rules as its detail read of each record: a record the caller may not open, or
 * that no longer exists, is not in the answer. Nothing it is not asked about is ever answered.
 */

/** The most candidate records one visibility question names: one Core page and its bounded overfetch. */
export const CORE_SEARCH_STAFF_VISIBILITY_MAX_REFS = 100;

/** One candidate record of an owner-checked unit of the owner module. */
export const CoreSearchStaffVisibilityRefSchema = Schema.Struct({
  resourceId: CoreSearchResourceIdSchema,
  resourceType: CoreSearchResourceTypeSchema,
});
export type CoreSearchStaffVisibilityRef = typeof CoreSearchStaffVisibilityRefSchema.Type;
export type CoreSearchStaffVisibilityRefInput = typeof CoreSearchStaffVisibilityRefSchema.Encoded;

/** The candidate records the caller's visibility is asked of. */
export const CoreSearchStaffVisibilityRequestSchema = Schema.Struct({
  refs: Schema.Array(CoreSearchStaffVisibilityRefSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CORE_SEARCH_STAFF_VISIBILITY_MAX_REFS),
  ),
});
export type CoreSearchStaffVisibilityRequest = typeof CoreSearchStaffVisibilityRequestSchema.Type;

/** The asked records the caller may see; any other asked record stays hidden. */
export const CoreSearchStaffVisibilityResponseSchema = Schema.Struct({
  visible: Schema.Array(CoreSearchStaffVisibilityRefSchema).check(
    Schema.isMaxLength(CORE_SEARCH_STAFF_VISIBILITY_MAX_REFS),
  ),
});
export type CoreSearchStaffVisibilityResponse = typeof CoreSearchStaffVisibilityResponseSchema.Type;

/** The identity of one record of a visibility question. */
export const coreSearchStaffVisibilityKey = ({
  resourceId,
  resourceType,
}: {
  readonly resourceId: string;
  readonly resourceType: string;
}): string => `${resourceType}\u0000${resourceId}`;
