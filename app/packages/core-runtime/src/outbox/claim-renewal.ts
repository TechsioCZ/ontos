/**
 * Keeps the claim of a worker that declares `maxClaimDurationMs` while its handler runs, and never past that bound.
 *
 * The runtime cannot tell a handler that hangs from one that works, so renewal is the owner's choice and always ends.
 * A worker that declares no bound is not renewed: its claim lasts one lease, and a stalled handler loses it then. For
 * one that does, the lease says how long the delivery of a **crashed** worker waits and the bound how long a **hung**
 * handler can hold it: no renewal is written past the bound, so the database hands the delivery on even if this
 * process never runs again. The renewal is a fiber beside the handler: it ends when the handler ends, however it ends,
 * and is interrupted with it, so a claim is never extended for work that no longer runs.
 *
 * A handler whose claim is gone is interrupted. Settlement already treats a lost claim as "nothing this runtime did
 * counts": it writes nothing and fails the cycle, because another worker owns the delivery and is running it. Letting
 * the handler go on would only start further effects beside that worker. Interrupting it is what a shutdown does to
 * every handler, and leaves the same state as a crash: handlers are idempotent under redelivery and record each effect
 * before they call its owner, so the next attempt recovers a call that was cut off instead of repeating it blindly.
 */
import { Cause, Clock, Deferred, Duration, Effect, Fiber } from 'effect';
import type { Exit } from 'effect';

import type { PersistenceFailure } from '../database/persistence-failure.ts';
import { OutboxClaimLostError } from './errors.ts';

/** A lease outlives two missed renewals. */
const RENEWALS_PER_LEASE = 3;
/** A failed renewal is tried again well inside the time one renewal covers. */
const RETRIES_PER_RENEWAL = 4;

export interface ClaimRenewal {
  /** Names the delivery in the service log; it carries no payload. */
  readonly annotations: Readonly<Record<string, number | string | undefined>>;
  /** When the claim was taken, on the Effect clock. */
  readonly claimedAtMs: number;
  readonly leaseDurationMs: number;
  /** The claim ends this long after it was taken, whatever its handler does. */
  readonly maxClaimDurationMs: number;
  /** Moves the end of the claim to `extensionMs` after `nowMs`, and only while this runtime still owns it. */
  readonly renew: (
    nowMs: number,
    extensionMs: number,
  ) => Effect.Effect<void, OutboxClaimLostError | PersistenceFailure>;
}

interface HeldClaim {
  /** No other worker can take the delivery before this instant. */
  readonly heldUntilMs: number;
  readonly nextRenewalInMs: number;
}

const claimLost = (reason: string) => new OutboxClaimLostError({ code: 'outbox_claim_lost', reason });

const renewalIntervalMs = (leaseDurationMs: number) => Math.floor(leaseDurationMs / RENEWALS_PER_LEASE);

const renewOnce = Effect.fnUntraced(function* renewOnce(
  { annotations, claimedAtMs, leaseDurationMs, maxClaimDurationMs, renew }: ClaimRenewal,
  { heldUntilMs, nextRenewalInMs }: HeldClaim,
): Effect.fn.Return<HeldClaim, OutboxClaimLostError> {
  const renewEveryMs = renewalIntervalMs(leaseDurationMs);
  const retryAfterMs = Math.floor(renewEveryMs / RETRIES_PER_RENEWAL);
  yield* Effect.sleep(Duration.millis(nextRenewalInMs));
  const startedAtMs = yield* Clock.currentTimeMillis;
  const endsAtMs = claimedAtMs + maxClaimDurationMs;
  if (startedAtMs >= endsAtMs) {
    return yield* claimLost('The Outbox Worker handler ran for the longest time its worker may hold a claim');
  }
  const extensionMs = Math.min(leaseDurationMs, endsAtMs - startedAtMs);
  // A process that was suspended past its lease still asks once: only the database knows whether the claim is gone.
  const patienceMs = Math.max(retryAfterMs, Math.min(renewEveryMs, heldUntilMs - startedAtMs));
  const renewed = yield* renew(startedAtMs, extensionMs).pipe(
    Effect.as(true),
    Effect.catchTag('PersistenceFailure', () => Effect.succeed(false)),
    Effect.timeoutOrElse({ duration: Duration.millis(patienceMs), orElse: () => Effect.succeed(false) }),
  );
  const nowMs = yield* Clock.currentTimeMillis;
  if (renewed) {
    const renewedUntilMs = startedAtMs + extensionMs;
    // A claim that reaches its bound has nothing left to renew: the next step is the end of it.
    const nextAtMs = renewedUntilMs === endsAtMs ? endsAtMs : startedAtMs + renewEveryMs;
    return { heldUntilMs: renewedUntilMs, nextRenewalInMs: Math.max(0, nextAtMs - nowMs) };
  }
  yield* Effect.annotateLogs(Effect.logWarning('Outbox claim renewal was not confirmed'), annotations);
  // Without another try inside the lease the claim cannot be proven any more, and another worker may take the delivery.
  if (nowMs + retryAfterMs >= heldUntilMs) {
    return yield* claimLost('The Outbox delivery claim could not be renewed within its lease');
  }
  return { heldUntilMs, nextRenewalInMs: retryAfterMs };
});

/** Renews until the claim is lost or its bound is reached; it never succeeds. */
const renewUntilLost = (renewal: ClaimRenewal, held: HeldClaim): Effect.Effect<never, OutboxClaimLostError> =>
  renewOnce(renewal, held).pipe(Effect.flatMap((next) => renewUntilLost(renewal, next)));

/**
 * Runs a handler while its claim is renewed and answers how the handler ended, or fails with the lost claim, which is
 * also how it ends at the bound. Either way it returns only after the handler and the renewal have both stopped,
 * finalizers and uninterruptible writes included.
 */
export const withRenewedClaim = Effect.fnUntraced(function* withRenewedClaim<Value, Failure, Requirements>(
  handler: Effect.Effect<Value, Failure, Requirements>,
  renewal: ClaimRenewal,
): Effect.fn.Return<Exit.Exit<Value, Failure>, OutboxClaimLostError, Requirements> {
  const lost = yield* Deferred.make<never, OutboxClaimLostError>();
  const running = yield* Effect.forkChild(handler, { startImmediately: true });
  const renewing = yield* renewUntilLost(renewal, {
    heldUntilMs: renewal.claimedAtMs + renewal.leaseDurationMs,
    nextRenewalInMs: renewalIntervalMs(renewal.leaseDurationMs),
  }).pipe(
    // Interrupted, it only stops: the handler has ended or is interrupted with it.
    Effect.onError((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Deferred.failCause(lost, cause).pipe(Effect.andThen(Fiber.interrupt(running))),
    ),
    Effect.forkChild,
  );
  const handled = yield* Fiber.await(running).pipe(Effect.ensuring(Fiber.interruptAll([renewing, running])));
  return (yield* Deferred.isDone(lost)) ? yield* Deferred.await(lost) : handled;
});
