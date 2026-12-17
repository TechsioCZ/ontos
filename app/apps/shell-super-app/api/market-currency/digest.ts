import { Effect } from 'effect';
import { Hex } from 'effect/encoding';
export const digest = (value: unknown) =>
  Effect.tryPromise({
    try: () => globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))),
    catch: () => new Error('Currency request digest failed'),
  }).pipe(Effect.map((bytes) => Hex.encode(new Uint8Array(bytes))));
