import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Result } from 'effect';
import { Hex } from 'effect/encoding';

import type { LexicalSlot } from './contracts.ts';
import { compileExactLexicalSlots } from './prepare.ts';
import { tokenizeLexicalText } from './text.ts';
import type { LexicalToken } from './text.ts';

// Hex keeps the delimiter out of every normalized token, including compatibility forms that
// fold to whitespace. Padding makes substring matching exact at both phrase boundaries.
const encodeTokens = (tokens: readonly LexicalToken[]): string =>
  ` ${tokens.map(({ normalized }) => Hex.encode(utf8ToBytes(normalized))).join(' ')} `;

export const encodeExactLexicalSurface = (text: string): string => encodeTokens(tokenizeLexicalText(text));

export const prepareExactLexicalSlots = (slots: readonly LexicalSlot[]) =>
  compileExactLexicalSlots(slots).pipe(Result.map((originals) => originals.map((slot) => slot.map(encodeTokens))));

export type ExactLexicalSlots = Result.Result.Success<ReturnType<typeof prepareExactLexicalSlots>>;
