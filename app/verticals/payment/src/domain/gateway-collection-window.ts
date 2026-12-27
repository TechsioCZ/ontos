import { Duration } from 'effect';

/** The original committed prepare precedes any provider send. Neither acknowledgement nor replay
 * restarts the customer window. A shorter replay limit is a conservative bound, never proof of expiry. */
export const collectionDeadlineMs = (
  preparedAtMs: number,
  replayExpiresAtMs: number | undefined,
  providerFamily: string,
  requestBody: Uint8Array | undefined,
): number => {
  const cap = preparedAtMs + Duration.toMillis(Duration.minutes(30));
  const end = Math.min(cap, replayExpiresAtMs ?? cap);
  if (providerFamily !== 'STRIPE' || requestBody === undefined) {
    return end;
  }
  // Stripe's exact persisted create form may specify an earlier absolute session expiry.
  const expiry = new URLSearchParams(new TextDecoder().decode(requestBody)).get('expires_at');
  if (expiry === null) {
    return end;
  }
  const seconds = Number(expiry);
  if (!Number.isFinite(seconds)) {
    return preparedAtMs;
  }
  const milliseconds = Duration.toMillis(Duration.seconds(seconds));
  return Number.isSafeInteger(milliseconds) ? Math.min(end, milliseconds) : preparedAtMs;
};
