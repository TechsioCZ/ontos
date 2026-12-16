import { Effect } from 'effect';

/** The SHA-256 of a text as lower-case hex: the digest every artifact of a report is cited by. */
export const sha256Hex = (text: string) =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  });

export const sha256OfBytes = (bytes: Uint8Array<ArrayBuffer>) =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  });
