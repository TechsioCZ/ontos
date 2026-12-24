import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { summarizeSymmyItemOutcome, SymmyItemOutcomeSchema } from '@app/shared-contracts/symmy';
import type { SymmyItemOutcome } from '@app/shared-contracts/symmy';
import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { Schema } from 'effect';

const reference = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(120));
const uuid = Schema.String.check(Schema.isUUID());
export const SymmyLifecycleRouteIdSchema = uuid.pipe(Schema.brand('SymmyExecutionRouteId'));
const policyId = reference.pipe(Schema.brand('SymmyJobLifecyclePolicyId'));
const recipientId = reference.pipe(Schema.brand('SymmyJobNotificationRecipientId'));
const positive = Schema.Int.check(Schema.isGreaterThan(0));

/** References are pinned from operator-owned route configuration, never from an ingress body. */
export const SymmyJobLifecyclePolicyRefSchema = Schema.Struct({
  notificationRequested: Schema.optionalKey(Schema.Boolean),
  policyId,
  revision: reference,
});
export type SymmyJobLifecyclePolicyRef = typeof SymmyJobLifecyclePolicyRefSchema.Type;

const finishedJob = {
  id: uuid,
  status: Schema.Literals(['completed_all', 'completed_partial', 'completed_none']),
};
const itemCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** How many items of a request ended with each `outcome` the job read names. */
export const SymmyItemCountsSchema = Schema.Struct({
  accepted: itemCount,
  not_accepted: itemCount,
  partial: itemCount,
});
export type SymmyItemCounts = typeof SymmyItemCountsSchema.Type;
export const noSymmyItemsCounted: SymmyItemCounts = { accepted: 0, not_accepted: 0, partial: 0 };
/** Adds the outcomes of these items to what was counted before them. */
export const countSymmyItemOutcomes = (
  counted: SymmyItemCounts,
  items: readonly SymmyItemOutcome[],
): SymmyItemCounts => {
  const counts = { ...counted };
  for (const item of items) {
    counts[summarizeSymmyItemOutcome(item)] += 1;
  }
  return counts;
};

/** A step that still waits for its owner. `unavailable` is none: a settled step reads it once its retries ended. */
const isOpenStatus = Schema.is(Schema.Literals(['executing', 'indeterminate', 'waiting']));

/** What a completed job reports, whole: its items, or their counts when they are more than one page of the job read. */
export const SymmyJobCompletionNotificationSchema = Schema.Struct({
  contract: Schema.Literal('INTERNAL_C14_NOTIFICATION_V1'),
  event: Schema.Literals(['symmy.import_job.completed', 'symmy.import_job.failed']),
  job: Schema.Union([
    Schema.Struct({
      ...finishedJob,
      items: Schema.NonEmptyArray(
        SymmyItemOutcomeSchema.check(
          Schema.makeFilter(({ effects }) => effects.length > 0 || 'A callback item must retain its effect outcomes'),
        ),
      ),
    }),
    Schema.Struct({ ...finishedJob, itemCounts: SymmyItemCountsSchema }),
  ]),
}).check(
  Schema.makeFilter(({ event, job }) => {
    if ('items' in job && job.items.some(({ effects }) => effects.some(({ status }) => isOpenStatus(status)))) {
      return 'Only terminal outcomes can be notified';
    }
    const counts = 'items' in job ? countSymmyItemOutcomes(noSymmyItemsCounted, job.items) : job.itemCounts;
    let expected = 'completed_partial';
    if (counts.accepted + counts.partial === 0) {
      expected = 'completed_none';
    } else if (counts.partial + counts.not_accepted === 0) {
      expected = 'completed_all';
    }
    return (
      (counts.accepted + counts.partial + counts.not_accepted > 0 &&
        job.status === expected &&
        event === (expected === 'completed_none' ? 'symmy.import_job.failed' : 'symmy.import_job.completed')) ||
      'Notification status must preserve the exact terminal per-effect outcomes'
    );
  }),
);
export type SymmyJobCompletionNotification = typeof SymmyJobCompletionNotificationSchema.Type;

const recipientUrl = Schema.URLFromString.check(
  Schema.makeFilter((url) =>
    url.protocol === 'https:' && url.username === '' && url.password === '' && url.search === '' && url.hash === ''
      ? undefined
      : 'A callback recipient must be an exact HTTPS URL without credentials, query, or fragment',
  ),
);

export const SymmyJobNotificationPolicySchema = Schema.Struct({
  ...SymmyJobLifecyclePolicyRefSchema.fields,
  authorization: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000))),
  initialBackoffMs: positive.check(Schema.isLessThanOrEqualTo(3_600_000)),
  maxAttempts: positive.check(Schema.isLessThanOrEqualTo(20)),
  maxBackoffMs: positive.check(Schema.isLessThanOrEqualTo(86_400_000)),
  recipientId,
  recipientUrl,
  routeId: SymmyLifecycleRouteIdSchema,
  tenantId: TenantIdSchema,
  timeoutMs: positive.check(Schema.isLessThanOrEqualTo(60_000)),
}).check(
  Schema.makeFilter(
    ({ initialBackoffMs, maxBackoffMs }) =>
      initialBackoffMs <= maxBackoffMs || 'The maximum callback delay must cover the initial delay',
  ),
);
export type SymmyJobNotificationPolicy = typeof SymmyJobNotificationPolicySchema.Type;

export const SymmyJobNotificationClaimSchema = Schema.Struct({
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  mode: Schema.Literals(['CLAIMED', 'DELIVERED', 'EXHAUSTED', 'BUSY', 'NOT_DUE', 'CONFLICT']),
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  wakeAtMs: Schema.optionalKey(positive),
});
export type SymmyJobNotificationClaim = typeof SymmyJobNotificationClaimSchema.Type;

export interface SymmyJobNotificationClaimInput {
  readonly claimToken: string;
  readonly context?: OutboxWorkerHandlerContext;
  readonly destinationDigest: string;
  readonly jobId: string;
  readonly payloadDigest: string;
  readonly policy: Pick<
    SymmyJobNotificationPolicy,
    'initialBackoffMs' | 'maxAttempts' | 'maxBackoffMs' | 'policyId' | 'recipientId' | 'revision' | 'timeoutMs'
  >;
}

export interface SymmyJobNotificationSettlement {
  readonly claimToken: string;
  readonly context?: OutboxWorkerHandlerContext;
  readonly delivered: boolean;
  readonly jobId: string;
  readonly retryable: boolean;
  readonly version: number;
}
