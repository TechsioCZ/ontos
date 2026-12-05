/**
 * The lease and the redelivery policy of this owner's Core Outbox Workers (#1403 R-13, #1400 LC-15).
 *
 * Core's descriptor type REQUIRES both on every Outbox Worker (`leaseDurationMs`, `retryPolicy`) and offers no default that can be
 * omitted, so a number has to be present. It is not this owner's number: it is exactly what the Codesmith Outbox Worker
 * generator writes into a new worker (`scripts/scaffolding/outbox-worker/scaffold.mts`), and the unit guard
 * `no-invented-recovery-numbers` fails when the two drift apart. This is the ONE place this owner holds them; no worker
 * descriptor carries a literal of its own.
 *
 * What they are NOT: a retry count, interval or wait of Communications. A type's own approved `RecoveryPolicy.maxAttempts`
 * (counted by Communications over its own attempt history, `domain/recovery/retry-eligibility.ts`) is the only limit of a
 * Technical Retry. Core's `retryPolicy` is only the cadence and ceiling of Core redelivering the same message, so a type
 * limit above `retryPolicy.maxAttempts` would be dead-lettered by Core first (visible to operators, never a send approval).
 * Whether Core can offer a default, or a redelivery that is not charged to its budget, is an open question for the Core owner.
 */
export const OUTBOX_WORKER_GENERATED_DEFAULTS = {
  leaseDurationMs: 30_000,
  retryPolicy: {
    initialBackoffMs: 1000,
    maxAttempts: 5,
    maxBackoffMs: 60_000,
    multiplier: 2,
  },
} as const;

/**
 * How late a due delivery of these workers may be before the message history calls it stuck (#1660, #1672): the longest wait
 * their own redelivery policy ever imposes between two attempts. A delivery that is due (or whose lease ended) this long ago
 * and still has not moved is not being moved by that policy any more. It is derived here, from the numbers above, so no other
 * file reads the redelivery policy; it retries, limits or schedules nothing.
 *
 * It assumes the worker host polls well within it. The host's poll interval (`OUTBOX_WORKER_POLL_INTERVAL_MS`, default 1 s, up
 * to 1 h) is configuration of Core's worker host process that this module's request service cannot read, so it is not added
 * here: a host polling less often than once a minute shows a delivery that merely waits for the next poll as stalled
 * (`docs/integrations/resend.md`, `DEPLOYMENT.md`).
 */
export const OUTBOX_WORKER_DUE_SLACK_MS = OUTBOX_WORKER_GENERATED_DEFAULTS.retryPolicy.maxBackoffMs;

/** How long one running attempt may hold its delivery before the history calls it stuck: its lease, then the same slack. */
export const OUTBOX_WORKER_RUNNING_LIMIT_MS =
  OUTBOX_WORKER_GENERATED_DEFAULTS.leaseDurationMs + OUTBOX_WORKER_DUE_SLACK_MS;
