import { Schema } from 'effect';

import { BuildReportSchema, ItemRecordsSchema, NotBuiltReasonSchema } from '../ports/output-builder.ts';
import { OwnerEvidenceSchema } from '../ports/outcomes.ts';

/** The fixed names of the stops that need a finer fact than the interface's `reason`. */
const StopCodeSchema = Schema.Literals([
  'ALL_OFFERS_WITHHELD',
  'CONTEXT_NOT_SERVED',
  'DUPLICATE_OFFER',
  'FEED_STATE_REFUSED',
  'ITEM_LIMIT',
  'NOT_A_FEED',
  'NO_ELIGIBLE_OFFER',
  'RECIPIENT_KEY_COLLISION',
  'REGISTRATION_INVALID',
]);

/**
 * The whole output cannot be built. `reason` is one the lifecycle's builder interface knows; `code` is the finer fact
 * (`reason` itself when none is named); `cause` is a diagnostic for the operator and never part of a public document.
 * `evidence`, `report` and `items` travel with a stop that came after the offers were judged: the owner evidence of a
 * proven empty set (`NO_ELIGIBLE_ITEMS`), what the operator is told about the offers that were judged and the whole
 * per-item record of it.
 */
export class OutputStopped extends Schema.TaggedError<OutputStopped>()('OutputStopped', {
  cause: Schema.String,
  code: Schema.optionalKey(StopCodeSchema),
  evidence: OwnerEvidenceSchema.pipe(Schema.Array, Schema.optionalKey),
  items: Schema.optionalKey(ItemRecordsSchema),
  reason: NotBuiltReasonSchema,
  report: Schema.optionalKey(BuildReportSchema),
}) {}
