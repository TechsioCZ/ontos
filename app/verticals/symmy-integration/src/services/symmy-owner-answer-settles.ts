import { Schema } from 'effect';

import { isWorkloadUnboundRefusal } from './symmy-job-worker-error.ts';
import { symmyJobRetryPolicy } from './symmy-worker-identity.service.ts';

/** What the owners already answered settles the effect before its own write: every retry would read the same answer. */
export class SymmyOwnerAnswerSettles extends Schema.TaggedError<SymmyOwnerAnswerSettles>()('SymmyOwnerAnswerSettles', {
  status: Schema.Literals(['accepted_no_change', 'conflict', 'denied']),
}) {}

/**
 * An owner that judged the request invalid (400) or refused it (422) without marking it retryable answers every retry
 * of the same pinned request the same way: the effect is denied, never left unavailable.
 */
export const ownerRefused = Schema.is(
  Schema.Struct({ retryable: Schema.optionalKey(Schema.Literal(false)), status: Schema.Literals([400, 422]) }),
);

const isNeverAwaited = Schema.is(Schema.Never);
/**
 * Tells a refusal that only says that the workload binding is not in effect, while its delivery has attempts left: the
 * effect waits for a retry. The last attempt, and a synchronous admission, which has no later one, settle it as any
 * denial.
 */
export const awaitsWorkloadBinding = (context: { readonly attemptNumber: number } | undefined) =>
  context !== undefined && context.attemptNumber < symmyJobRetryPolicy.maxAttempts
    ? isWorkloadUnboundRefusal
    : isNeverAwaited;
