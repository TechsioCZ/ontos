import { utf8ToBytes } from '@noble/hashes/utils.js';

/** No byte of well formed UTF-8, so what follows it can never be read as text. */
const NOT_UTF8 = 0xff;
const BYTE = 256;

/**
 * The bytes of a text for hashing, different for any two different strings. Well formed text is its UTF-8; a string with
 * an unpaired surrogate, which UTF-8 would replace and so merge with others, is marked and given as its UTF-16 code units.
 */
export const losslessBytes = (value: string): Uint8Array => {
  if (value.isWellFormed()) {
    return utf8ToBytes(value);
  }
  // one code unit at a time: read at its own index, a surrogate pair would be taken as one character
  const units = Array.from({ length: value.length }, (_, index) => value.slice(index, index + 1).codePointAt(0) ?? 0);
  return Uint8Array.from([NOT_UTF8, ...units.flatMap((unit) => [Math.floor(unit / BYTE) % BYTE, unit % BYTE])]);
};
