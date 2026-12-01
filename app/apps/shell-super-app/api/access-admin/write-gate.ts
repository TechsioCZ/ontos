import { Context, Layer } from 'effect';

/*
 * The ship gates of the access-administration writes: whether Novinky (adopt, decline, undo) and
 * "Lidé" may write at all, and why not.
 *
 * Each surface has its own gate, so one is never opened by the proof of another. The server enforces
 * its gate on every write (a retryable 503, never a denial and never a silent no-op) and reports it to
 * the screen, which must display the answer rather than decide for itself. The composition chooses:
 * Novinky is provided the proven layer because the real-gate suite
 * (`tests/integration/access-admin-shell-http.test.ts`) proves its writes over HTTP; a composition
 * that provides a closed gate withdraws them again. Nothing here is ever read from a request body.
 */

export interface AccessChangesWriteGate {
  readonly available: boolean;
  readonly reason: string;
}

/** The reason a closed gate reports. */
export const WRITES_PENDING_REAL_GATE = 'pending real-gate verification';

export const closedWriteGate: AccessChangesWriteGate = Object.freeze({
  available: false,
  reason: WRITES_PENDING_REAL_GATE,
});

export class AccessChangesWriteAvailability extends Context.Service<
  AccessChangesWriteAvailability,
  AccessChangesWriteGate
>()('@app/shell-super-app/api/access-admin/write-gate/AccessChangesWriteAvailability') {}

/** Adopt, decline and undo run; each is still decided by its own capability and Core's own checks. */
export const AccessChangesWritesProvenLive: Layer.Layer<AccessChangesWriteAvailability> = Layer.succeed(
  AccessChangesWriteAvailability,
  Object.freeze({ available: true, reason: 'proven by the real-gate suite' }),
);
