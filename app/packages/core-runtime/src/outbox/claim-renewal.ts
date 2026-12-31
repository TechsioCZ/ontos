/** Renewal stops at the owner’s bound. A live handler then yields the delivery for continuation. */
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
): Effect.fn.Return<HeldClaim | null, OutboxClaimLostError> {
  const renewEveryMs = renewalIntervalMs(leaseDurationMs);
  const retryAfterMs = Math.floor(renewEveryMs / RETRIES_PER_RENEWAL);
  yield* Effect.sleep(Duration.millis(nextRenewalInMs));
  const startedAtMs = yield* Clock.currentTimeMillis;
  const endsAtMs = claimedAtMs + maxClaimDurationMs;
  if (startedAtMs >= endsAtMs) {
    return null;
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

const renewUntilBound = (renewal: ClaimRenewal, held: HeldClaim): Effect.Effect<void, OutboxClaimLostError> =>
  renewOnce(renewal, held).pipe(
    Effect.flatMap((next) => (next === null ? Effect.void : renewUntilBound(renewal, next))),
  );

/** Null means a planned continuation. Wait for handler finalizers before returning the claim. */
export const withRenewedClaim = Effect.fnUntraced(function* withRenewedClaim<Value, Failure, Requirements>(
  handler: Effect.Effect<Value, Failure, Requirements>,
  renewal: ClaimRenewal,
): Effect.fn.Return<Exit.Exit<Value, Failure> | null, OutboxClaimLostError, Requirements> {
  const ended = yield* Deferred.make<null, OutboxClaimLostError>();
  const running = yield* Effect.forkChild(handler, { startImmediately: true });
  const renewing = yield* renewUntilBound(renewal, {
    heldUntilMs: renewal.claimedAtMs + renewal.leaseDurationMs,
    nextRenewalInMs: renewalIntervalMs(renewal.leaseDurationMs),
  }).pipe(
    Effect.tap(() => Deferred.succeed(ended, null).pipe(Effect.andThen(Fiber.interrupt(running)))),
    // Interrupted, it only stops: the handler has ended or is interrupted with it.
    Effect.onError((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Deferred.failCause(ended, cause).pipe(Effect.andThen(Fiber.interrupt(running))),
    ),
    Effect.forkChild,
  );
  const handled = yield* Fiber.await(running).pipe(Effect.ensuring(Fiber.interruptAll([renewing, running])));
  return (yield* Deferred.isDone(ended)) ? yield* Deferred.await(ended) : handled;
});
