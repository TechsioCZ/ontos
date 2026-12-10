import { SafeIdentitySchema } from '@app/communications-contracts/message-handoff';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { Option, Schema } from 'effect';

import { losslessBytes } from './lossless-bytes.ts';

/**
 * The longest id a reference is made of, the same bound Resend's answer is read with (`@app/email-delivery`). It only keeps
 * an absurd id out of memory: any longer id that could still be represented is hashed, so a representation limit never
 * discards an acceptance (#1650 GOLD G).
 */
const MAX_EXTERNAL_ID_LENGTH = 4096;
/** Reserved for the references written here, so that no id passed through can stand for another one's hash. */
const HASHED_PREFIX = 'sha256:';

const isSafeIdentity = Schema.is(SafeIdentitySchema);

/**
 * The safe reference of a provider's own identity of a submission or an event (#1650). ONE function for the receipt of a
 * submission and for what a later event names, so both give the same reference. An id the published safe identity holds
 * passes unchanged; any other id of 1 to 4096 characters becomes the SHA-256 of exactly that id. Nothing is cut or
 * rewritten, and the raw id is not kept: no lookup by it exists. No reference for an empty or longer id.
 */
export const providerReferenceOf = (externalId: string): Option.Option<string> => {
  if (externalId.length === 0 || externalId.length > MAX_EXTERNAL_ID_LENGTH) {
    return Option.none();
  }
  return Option.some(
    isSafeIdentity(externalId) && !externalId.startsWith(HASHED_PREFIX)
      ? externalId
      : `${HASHED_PREFIX}${bytesToHex(sha256(losslessBytes(externalId)))}`,
  );
};
