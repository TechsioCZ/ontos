import { Effect } from 'effect';
import { Base64Url, Hex } from 'effect/encoding';

const CODE_BYTES = 32;
const SHOP_ENTRY_PATH = '/api/ontos/staff-session';

/**
 * The one-time code of one start: made in this browser and sent to the backend only as its digest, so no stored
 * payload, answer or audit row ever holds a value that opens the customer's session.
 */
export const newHandoffCode = Effect.fn('CustomerImpersonation.newHandoffCode')(function* newHandoffCode() {
  const code = Base64Url.encode(globalThis.crypto.getRandomValues(new Uint8Array(CODE_BYTES)));
  const digest = yield* Effect.tryPromise(() =>
    globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(code)),
  ).pipe(Effect.timeout('5 seconds'));
  return { code, handoffDigest: Hex.encode(new Uint8Array(digest)) };
});

/** The shop's entry with the code in the fragment, which a browser never sends to a server. */
export const shopEntryUrl = (shopOrigin: string, code: string) =>
  `${new URL(SHOP_ENTRY_PATH, shopOrigin).toString()}#${code}`;
