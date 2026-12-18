import { Schema } from 'effect';

/*
 * The refresh values of this module (#1738, DEV-07, recorded in CHANNEL_PUBLICATION.md) and the one rule that decides
 * whether a target is due. The interval bounds a Tenant may choose are in `operations/refresh-interval.ts`. Every pass
 * enumerates the owner inventory; `incremental.ts` takes over only answers their owners attest unchanged.
 */

/** The longest a baseline is carried on before every owner is asked again (#1739), a Tenant cannot change it. */
export const FULL_RECONCILIATION_MS = 86_400_000;

/** How long one attempt, and one delivery of its message, may run before another worker takes over. */
export const ATTEMPT_LEASE_MS = 900_000;
export const SCHEDULER_TICK_MS = 30_000;
/** How often the owners of an application and Channel are asked what changed, where that takes a delivery of its own. */
export const SIGNAL_CHECK_MS = 300_000;
/** A target due for longer than this without an admission is reported. */
export const DUE_AGE_WARNING_MS = 900_000;
/** An unanswered request is announced again only after its message had time to be delivered and retried. */
const INTENT_REANNOUNCE_MS = 300_000;
/** Each further unanswered request doubles that wait, up to 64 times it, so a target nobody builds stays quiet. */
const REANNOUNCE_DOUBLINGS = 6;
export const UNANSWERED_COUNTED = REANNOUNCE_DOUBLINGS + 1;
/** How long a request waits for the build that was already running when it arrived, before its message is read again. */
export const BUSY_DELIVERY_RETRY_MS = 30_000;
/** A published revision is rebuilt this long before the bound its owners stated, so the address does not go dark. */
const BOUNDARY_LEAD_MS = 60_000;
/**
 * The waits before a build that could not be completed is tried again, by how many attempts of the target have failed in
 * a row (#1741). After the last one only the target's interval and new signals bring it forward.
 */
const RETRY_BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000] as const;
export const FAILURES_COUNTED = RETRY_BACKOFF_MS.length + 1;

/** The wait before the next try after `failures` failed attempts in a row, or nothing when the short tries are spent. */
export const retryDelayOf = (failures: number): number | undefined => RETRY_BACKOFF_MS[failures - 1];

export const DueReasonSchema = Schema.Literals([
  'BOOTSTRAP',
  'BOUNDARY',
  'CONFIGURATION',
  'INTENT',
  'INTERVAL',
  'INVALIDATION',
  'RECOVERY',
]);
export type DueReason = typeof DueReasonSchema.Type;

/** What is stored about one active target that the decision reads. Instants are epoch milliseconds. */
export interface RefreshFacts {
  readonly activationEpoch: number;
  readonly configurationVersion: number;
  /** The newest invalidation of the target. */
  readonly invalidation?: { readonly businessIntentKey: string; readonly sequence: number } | undefined;
  /** The newest generation attempt of the target. */
  readonly latestAttempt?:
    | {
        readonly activationEpoch: number;
        readonly configurationVersion: number;
        readonly fencingToken: number;
        readonly generationSequence: number;
        readonly id: string;
        readonly invalidationSequenceSeen: number;
        readonly leaseExpiresAt: number;
        readonly startedAt: number;
        readonly state: string;
      }
    | undefined;
  readonly nextDueAt?: number | undefined;
  /** The newest unanswered request of the current epoch, and how many wait (counted up to `UNANSWERED_COUNTED`). */
  readonly openIntent?:
    | { readonly id: string; readonly requestedAt: number; readonly unanswered?: number | undefined }
    | undefined;
  readonly published?: { readonly generationSequence: number; readonly validUntil?: number | undefined } | undefined;
}

export interface DueSlot {
  readonly reason: DueReason;
  /** Names the occasion: one occasion is admitted once, however often and by however many schedulers it is seen. */
  readonly slot: string;
}

type Rule = (facts: RefreshFacts, now: number) => DueSlot | undefined;

/** The keys of the invalidations an attempt records about its own result, which therefore do not overtake it. */
export const ownInvalidationKeys = (attemptId: string): string[] => [
  `continuity:${attemptId}`,
  `no-eligible-items:${attemptId}`,
];

/** An invalidation the last attempt did not see; the ones an attempt recorded about its own result do not count. */
const unseenInvalidation: Rule = ({ invalidation, latestAttempt }) =>
  invalidation === undefined ||
  latestAttempt === undefined ||
  invalidation.sequence <= latestAttempt.invalidationSequenceSeen ||
  ownInvalidationKeys(latestAttempt.id).includes(invalidation.businessIntentKey)
    ? undefined
    : { reason: 'INVALIDATION', slot: `invalidation:${invalidation.sequence}` };

const reannounceAfter = (unanswered: number): number =>
  INTENT_REANNOUNCE_MS * 2 ** Math.min(unanswered - 1, REANNOUNCE_DOUBLINGS);

const unansweredIntent: Rule = ({ latestAttempt, openIntent }, now) =>
  openIntent !== undefined &&
  now - openIntent.requestedAt > reannounceAfter(openIntent.unanswered ?? 1) &&
  openIntent.requestedAt > (latestAttempt?.startedAt ?? 0)
    ? { reason: 'INTENT', slot: `intent:${openIntent.id}` }
    : undefined;

const rules: readonly Rule[] = [
  unansweredIntent,
  ({ activationEpoch, latestAttempt }) =>
    latestAttempt === undefined || latestAttempt.activationEpoch !== activationEpoch
      ? { reason: 'BOOTSTRAP', slot: `bootstrap:${activationEpoch}` }
      : undefined,
  // An attempt still in flight whose lease ran out: its worker is gone.
  ({ latestAttempt }) =>
    latestAttempt?.state === 'RUNNING' || latestAttempt?.state === 'UNKNOWN'
      ? { reason: 'RECOVERY', slot: `recovery:${latestAttempt.id}:${latestAttempt.fencingToken}` }
      : undefined,
  unseenInvalidation,
  ({ configurationVersion, latestAttempt }) =>
    latestAttempt !== undefined && latestAttempt.configurationVersion < configurationVersion
      ? { reason: 'CONFIGURATION', slot: `configuration:${configurationVersion}` }
      : undefined,
  // Until an attempt has started inside the lead of the published revision's own bound: an earlier attempt, failed or
  // not, says nothing about what holds at that bound.
  ({ latestAttempt, published }, now) =>
    published?.validUntil !== undefined &&
    published.validUntil <= now + BOUNDARY_LEAD_MS &&
    (latestAttempt?.startedAt ?? 0) < published.validUntil - BOUNDARY_LEAD_MS
      ? { reason: 'BOUNDARY', slot: `boundary:${published.generationSequence}` }
      : undefined,
  ({ nextDueAt }, now) =>
    nextDueAt === undefined || nextDueAt <= now
      ? { reason: 'INTERVAL', slot: `interval:${nextDueAt ?? 'initial'}` }
      : undefined,
];

/**
 * Why the target is due at `now`, or nothing; the first rule that names an occasion wins. A target with a running
 * attempt inside its lease is never due.
 */
export const dueSlotOf = (facts: RefreshFacts, now: number): DueSlot | undefined =>
  facts.latestAttempt?.state === 'RUNNING' && facts.latestAttempt.leaseExpiresAt > now
    ? undefined
    : rules.flatMap((rule) => rule(facts, now) ?? [])[0];
