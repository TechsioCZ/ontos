import { Schema } from 'effect';

/** The Tenant-wide rebuild of the Assortment staff search entries names nothing: it rebuilds every record. */
export const RebuildStaffSearchPayloadSchema = Schema.Struct({});
export type RebuildStaffSearchPayload = typeof RebuildStaffSearchPayloadSchema.Type;

/** How many Assortment records the rebuild indexed. */
export const RebuildStaffSearchResultSchema = Schema.Struct({
  indexed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type RebuildStaffSearchResult = typeof RebuildStaffSearchResultSchema.Type;

/** The rebuild could not complete; nothing of it was committed. */
export class RebuildStaffSearchRejected extends Schema.TaggedError<RebuildStaffSearchRejected>()(
  'RebuildStaffSearchRejected',
  {
    code: Schema.Literal('assortment_staff_search_rebuild_unavailable'),
    reason: Schema.String,
  },
) {}
