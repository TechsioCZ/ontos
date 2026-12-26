import { Schema } from 'effect';

/**
 * Why a Privacy measure delivery did not end as done. `retryable` is the Outbox Worker's own failure vocabulary: a rejected
 * delivery is never retried, an unavailable one is, and none of them marks the measure as executed or reported.
 */
export class ExecutePrivacyMeasureWorkerRejected extends Schema.TaggedError<ExecutePrivacyMeasureWorkerRejected>()(
  'ExecutePrivacyMeasureWorkerRejected',
  {
    code: Schema.Literals([
      'WORKER_CONTEXT_INVALID',
      'MEASURE_RESOURCE_FOREIGN',
      'MEASURE_SCOPE_UNKNOWN',
      'MEASURE_NOT_EXECUTED',
      'MEASURE_NOT_REPORTED',
      'MEASURE_UNRESOLVED',
    ]),
    reason: Schema.String,
    retryable: Schema.Boolean,
  },
) {}
