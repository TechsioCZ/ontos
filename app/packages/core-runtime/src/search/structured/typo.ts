import { utf8ToBytes } from '@noble/hashes/utils.js';

import { Effect } from 'effect';

import type { LexicalPolicy } from '../lexical/contracts.ts';
import { typoBudget } from '../lexical/match.ts';
import { boundedCodePointEditDistance, lexicalCodePoints } from '../lexical/text.ts';
import type { LexicalToken } from '../lexical/text.ts';
import { compareCoreSearchText } from './contracts.ts';
import {
  STRUCTURED_TYPO_LONG_CODE_POINTS,
  STRUCTURED_TYPO_MAX_CODE_POINTS,
  STRUCTURED_TYPO_MIN_CODE_POINTS,
  STRUCTURED_TYPO_TERMS_PER_TOKEN,
} from './model.ts';
import type { CoreSearchProjectionUnavailableError } from '../projection.ts';
import type { MorphologyLexicon, TypoCandidate, TypoCandidateSource } from './model.ts';

/*
 * Symmetric-delete typo expansion. If the optimal-string-alignment distance of two strings is at
 * most k, both reach a common string by at most k deletions. The index stores, per vocabulary term,
 * the keys of its delete strings; a query token probes with the keys of its own delete strings and
 * every returned term is verified with the real distance, which also removes key collisions.
 *
 * Keys are a signed 64-bit FNV-1a hash of UTF-8(scope id + U+0000 + delete string): the write side
 * and the query side derive them with the same function, so a key collision only adds a candidate
 * that verification rejects.
 */

export type TypoDeletions = 0 | 1 | 2;

/** A verified typo term of one query token. */
export interface TypoTerm extends TypoCandidate {
  readonly distance: 1 | 2;
}

/** The typo terms selected for one query token, best first. */
export interface TypoTokenExpansion {
  readonly terms: readonly TypoTerm[];
  /** Normalized query token. */
  readonly token: string;
}

/** Changes of one entry's typo terms; each side is distinct and keeps its input order. */
export interface TypoFrequencyDiff<Key> {
  readonly added: readonly Key[];
  readonly removed: readonly Key[];
}

/** Separates the scope id from the delete string in the hashed key input. */
const TYPO_KEY_SALT_SEPARATOR = '\u0000';

/**
 * Distinct query tokens that probe the dictionary in one query, in token order. Later tokens get no
 * typo terms and keep their direct, morphology and synonym matching.
 */
export const TYPO_MAX_PROBE_TOKENS = 8;

/**
 * Probe keys of one query token: every delete string of a 32 code point token under budget 2,
 * 1 + 32 + 496. Longer eligible tokens probe only their first 32 code points.
 */
export const TYPO_MAX_KEYS_PER_TOKEN = 529;

const codePointLength = (text: string): number => lexicalCodePoints(text).length;

/** Vocabulary rule: a folded letters-only token of 5 to 32 code points. */
export const isTypoVocabularyToken = (token: LexicalToken): boolean => {
  const length = codePointLength(token.normalized);
  return token.expandable && length >= STRUCTURED_TYPO_MIN_CODE_POINTS && length <= STRUCTURED_TYPO_MAX_CODE_POINTS;
};

/** Deletions indexed for a vocabulary term: one below 9 code points, two from 9. */
export const typoIndexDeletions = (term: string): 1 | 2 =>
  codePointLength(term) < STRUCTURED_TYPO_LONG_CODE_POINTS ? 1 : 2;

/**
 * Every distinct string reachable from `text` by at most `deletions` code point deletions,
 * `text` itself first.
 */
export const typoDeleteStrings = (text: string, deletions: TypoDeletions): readonly string[] => {
  const reached = new Set([text]);
  let level: readonly string[] = [text];
  for (let depth = 0; depth < deletions; depth += 1) {
    const next = new Set<string>();
    for (const value of level) {
      const points = lexicalCodePoints(value);
      for (let index = 0; index < points.length; index += 1) {
        next.add(points.toSpliced(index, 1).join(''));
      }
    }
    level = [...next];
    for (const value of level) {
      reached.add(value);
    }
  }
  return [...reached];
};

/**
 * A 64-bit FNV-1a state as two unsigned 32-bit halves in exact double arithmetic, so each byte
 * costs no bigint operation.
 */
interface FnvState {
  readonly high: number;
  readonly low: number;
}

/** The standard FNV-1a 64-bit offset basis, 0xcbf29ce484222325. */
const FNV_OFFSET_BASIS: FnvState = { high: 0xcb_f2_9c_e4, low: 0x84_22_23_25 };
/** The FNV 64-bit prime is 2^40 + 0x1b3: its low part multiplies both halves... */
const FNV_PRIME_LOW = 0x1_b3;
/** ...and its 2^40 part moves the low half 8 bits (a factor of 2^8) up into the high half. */
const FNV_PRIME_HIGH_FACTOR = 2 ** 8;
const BYTE_RANGE = 2 ** 8;
const UINT32_RANGE = 2 ** 32;
const HALF_RANGE = 2n ** 32n;
const KEY_BITS = 64;

/** Exclusive or of two bytes, bit by bit. */
const xorByte = (left: number, right: number): number => {
  let result = 0;
  for (let bit = 1; bit < BYTE_RANGE; bit *= 2) {
    if (Math.floor(left / bit) % 2 !== Math.floor(right / bit) % 2) {
      result += bit;
    }
  }
  return result;
};

/** Folds `bytes` into an FNV-1a 64-bit state: xor the byte into the low bits, multiply modulo 2^64. */
const fnv1a = (state: FnvState, bytes: Uint8Array): FnvState => {
  let { high, low } = state;
  for (const byte of bytes) {
    const lowByte = low % BYTE_RANGE;
    const mixed = low - lowByte + xorByte(lowByte, byte);
    // Every intermediate stays below 2^43, so each product and sum is exact.
    const product = mixed * FNV_PRIME_LOW;
    const carry = Math.floor(product / UINT32_RANGE);
    high = (high * FNV_PRIME_LOW + mixed * FNV_PRIME_HIGH_FACTOR + carry) % UINT32_RANGE;
    low = product - carry * UINT32_RANGE;
  }
  return { high, low };
};

/** The state after the scope id and the separator: every key of one scope starts from it. */
const scopeKeyState = (scopeId: string): FnvState =>
  fnv1a(FNV_OFFSET_BASIS, utf8ToBytes(`${scopeId}${TYPO_KEY_SALT_SEPARATOR}`));

/** The key of a delete string from its scope state, reinterpreted as a signed int64 for SQL `bigint`. */
const keyFrom = (scope: FnvState, deleteString: string): bigint => {
  const { high, low } = fnv1a(scope, utf8ToBytes(deleteString));
  return BigInt.asIntN(KEY_BITS, BigInt(high) * HALF_RANGE + BigInt(low));
};

/**
 * Scope-salted key of one delete string: the 64-bit FNV-1a hash (standard offset basis and prime)
 * of UTF-8(`scopeId` + U+0000 + `deleteString`), wrapped modulo 2^64 and reinterpreted as a signed
 * int64. `scopeId` is the decimal scope id, so equal strings of two slices never share a key by
 * construction, only by collision.
 */
export const typoDeleteKey = (scopeId: string, deleteString: string): bigint =>
  keyFrom(scopeKeyState(scopeId), deleteString);

const distinctKeys = (scopeId: string, deleteStrings: readonly string[]): readonly bigint[] => {
  const scope = scopeKeyState(scopeId);
  return [...new Set(deleteStrings.map((deleteString) => keyFrom(scope, deleteString)))];
};

/** The `delete_keys` of one vocabulary term, distinct. */
export const typoIndexKeys = (scopeId: string, term: string): readonly bigint[] =>
  distinctKeys(scopeId, typoDeleteStrings(term, typoIndexDeletions(term)));

/**
 * Whether a query token can reach a vocabulary term at all: it has a budget and at most `budget`
 * code points more than the longest vocabulary term. Decided by length, before any delete string
 * is generated.
 */
export const isTypoProbeToken = (normalized: string, budget: TypoDeletions): boolean =>
  budget !== 0 && codePointLength(normalized) - budget <= STRUCTURED_TYPO_MAX_CODE_POINTS;

/**
 * The probe keys of one query token under its budget, distinct and at most
 * `TYPO_MAX_KEYS_PER_TOKEN`; empty when the token does not probe. For a longer token, each
 * truncated code point either removes a query-side deletion or costs one extra term-side deletion.
 * Since the term is at most 32 code points, it has enough spare deletions for that suffix, so every
 * term in reach still shares a key. Verification uses the full token.
 */
export const typoQueryKeys = (scopeId: string, normalized: string, budget: TypoDeletions): readonly bigint[] => {
  if (!isTypoProbeToken(normalized, budget)) {
    return [];
  }
  const prefix = lexicalCodePoints(normalized).slice(0, STRUCTURED_TYPO_MAX_CODE_POINTS).join('');
  return distinctKeys(scopeId, typoDeleteStrings(prefix, budget));
};

const compareTypoTerms = (left: TypoTerm, right: TypoTerm): number =>
  left.distance - right.distance ||
  right.documentFrequency - left.documentFrequency ||
  compareCoreSearchText(left.term, right.term);

/** A distinct lookup candidate, split into code points once for every token it is verified against. */
interface TypoCandidateTerm extends TypoCandidate {
  readonly points: readonly string[];
}

/**
 * The distinct candidates of one lookup, each with its largest reported frequency, by code point
 * length: a token is compared only with terms whose length is within its budget.
 */
const candidatesByLength = (
  candidates: readonly TypoCandidate[],
): ReadonlyMap<number, readonly TypoCandidateTerm[]> => {
  const frequencies = new Map<string, number>();
  for (const { documentFrequency, term } of candidates) {
    frequencies.set(term, Math.max(frequencies.get(term) ?? documentFrequency, documentFrequency));
  }
  const byLength = new Map<number, TypoCandidateTerm[]>();
  for (const [term, documentFrequency] of frequencies) {
    const points = lexicalCodePoints(term);
    const sameLength = byLength.get(points.length) ?? [];
    sameLength.push({ documentFrequency, points, term });
    byLength.set(points.length, sameLength);
  }
  return byLength;
};

interface TypoVerification {
  readonly budget: TypoDeletions;
  readonly candidates: ReadonlyMap<number, readonly TypoCandidateTerm[]>;
  readonly exceptions: ReadonlySet<string>;
  readonly lexicon: MorphologyLexicon | undefined;
  readonly normalized: string;
  readonly prefix: boolean;
}

/**
 * Every candidate within the budget of one token, with the candidate's frequency and not yet cut;
 * none when the token itself is a typo exception (a protected original). Otherwise a candidate at
 * distance 1 to the budget by exact optimal-string-alignment distance, not a typo exception
 * (a protected target), not a term an earlier mechanism already matches (with `prefix` on, a term
 * that starts with the token; with a `lexicon`, a term that shares an attested lexeme with it).
 */
const verifyTypoTerms = (input: TypoVerification): readonly TypoTerm[] => {
  const { budget, candidates, exceptions, lexicon, normalized, prefix } = input;
  // A protected original is never corrected, whatever budget the caller passes.
  if (exceptions.has(normalized)) {
    return [];
  }
  const points = lexicalCodePoints(normalized);
  const lexemes = new Set(lexicon?.lookup(normalized));
  const inflects = (term: string): boolean =>
    lexemes.size > 0 && lexicon !== undefined && lexicon.lookup(term).some((lexeme) => lexemes.has(lexeme));
  const verified: TypoTerm[] = [];
  for (let length = points.length - budget; length <= points.length + budget; length += 1) {
    for (const candidate of candidates.get(length) ?? []) {
      const { documentFrequency, term } = candidate;
      if (!exceptions.has(term) && !(prefix && term.startsWith(normalized))) {
        const distance = boundedCodePointEditDistance(points, candidate.points, budget);
        if ((distance === 1 || distance === 2) && !inflects(term)) {
          verified.push({ distance, documentFrequency, term });
        }
      }
    }
  }
  return verified;
};

/**
 * The best K of verified terms: a term no counted document carries takes no place; then
 * distance ascending, document frequency descending, term in code point order.
 */
const rankTypoTerms = (terms: readonly TypoTerm[]): readonly TypoTerm[] =>
  terms
    .filter(({ documentFrequency }) => documentFrequency > 0)
    .toSorted(compareTypoTerms)
    .slice(0, STRUCTURED_TYPO_TERMS_PER_TOKEN);

/**
 * Verifies lookup candidates against one query token and keeps the best K: distance ascending,
 * document frequency descending, term in code point order. A token that is itself a typo exception
 * has no terms. A term is kept only when its distance is between 1 and the budget, it is live in
 * the slice and it is not a typo exception. A term an
 * earlier mechanism already matches takes no place among the K: with `prefix` on, a term that
 * starts with the token; with a `lexicon`, a term that shares an attested lexeme with the token.
 */
export const selectTypoTerms = (input: {
  readonly budget: TypoDeletions;
  readonly candidates: readonly TypoCandidate[];
  readonly exceptions: ReadonlySet<string>;
  /** The morphology lexicon when the policy enables morphology, else absent. */
  readonly lexicon?: MorphologyLexicon | undefined;
  readonly normalized: string;
  readonly prefix: boolean;
}): readonly TypoTerm[] =>
  rankTypoTerms(
    verifyTypoTerms({ ...input, candidates: candidatesByLength(input.candidates), lexicon: input.lexicon }),
  );

/** One lookup of every probe key, called on its own source so that the source keeps its receiver. */
const lookupTypoCandidates = (
  typo: TypoCandidateSource,
  keys: readonly bigint[],
): Effect.Effect<readonly TypoCandidate[], CoreSearchProjectionUnavailableError> =>
  typo.mode === 'public' ? typo.source.lookup(keys) : typo.source.lookupVisible(keys);

interface TypoProbe {
  readonly budget: 1 | 2;
  readonly keys: readonly bigint[];
}

/** Budget and probe keys of the first `TYPO_MAX_PROBE_TOKENS` budgeted tokens that probe, in token order. */
const typoProbes = (scopeId: string, budgets: ReadonlyMap<string, 1 | 2>): ReadonlyMap<string, TypoProbe> => {
  const probes = new Map<string, TypoProbe>();
  for (const [normalized, budget] of budgets) {
    if (probes.size === TYPO_MAX_PROBE_TOKENS) {
      break;
    }
    const keys = typoQueryKeys(scopeId, normalized, budget);
    if (keys.length > 0) {
      probes.set(normalized, { budget, keys });
    }
  }
  return probes;
};

/** Distinct normalized tokens with a typo budget, in token order. */
const typoBudgets = (
  tokens: readonly LexicalToken[],
  policy: LexicalPolicy,
  exceptions: ReadonlySet<string>,
): ReadonlyMap<string, 1 | 2> => {
  const budgets = new Map<string, 1 | 2>();
  for (const token of tokens) {
    const budget = typoBudget(token, policy, exceptions);
    if (budget !== 0) {
      budgets.set(token.normalized, budget);
    }
  }
  return budgets;
};

/** The verified terms of every probing token, uncut. */
const verifyProbes = (
  probes: ReadonlyMap<string, TypoProbe>,
  candidates: readonly TypoCandidate[],
  context: Pick<TypoVerification, 'exceptions' | 'lexicon' | 'prefix'>,
): ReadonlyMap<string, readonly TypoTerm[]> => {
  const byLength = candidatesByLength(candidates);
  return new Map(
    [...probes].map(([normalized, { budget }]) => [
      normalized,
      verifyTypoTerms({ ...context, budget, candidates: byLength, normalized }),
    ]),
  );
};

/**
 * Typo terms of the original query tokens with one lookup for all of them. A token without a typo
 * budget (too short, not letters only, an exception, typo disabled) is absent from the result. A
 * budgeted token that does not probe has no terms and is never verified against candidates: one
 * too long to reach a vocabulary term or one after the first eight that probe. The lookup is
 * skipped when no token probes. `lexicon` is the morphology lexicon of the query, absent when
 * morphology does not apply; it is used only when the policy enables morphology.
 *
 * Every candidate is verified by exact distance before anything is cut; protected originals (an
 * exception has no budget) and protected targets (an exception is never a term) take no place.
 * The K cut ranks on the frequencies the one lookup reports: the slice frequencies of a public
 * slice, the caller-visible counts of a staff corpus, whose lookup runs whenever a token probes,
 * whatever its dictionary holds.
 */
export const expandTypoTokens = Effect.fn('CoreSearch.structured.expandTypoTokens')(function* expandTypoTokens(input: {
  readonly exceptions: ReadonlySet<string>;
  readonly lexicon?: MorphologyLexicon | undefined;
  readonly policy: LexicalPolicy;
  readonly scopeId: string;
  /** The public slice dictionary, or for a staff read only the caller-visible lookup. */
  readonly source: TypoCandidateSource;
  readonly tokens: readonly LexicalToken[];
}) {
  const { exceptions, policy, scopeId, source, tokens } = input;
  const lexicon = policy.morphology.kind === 'enabled' ? input.lexicon : undefined;
  const budgets = typoBudgets(tokens, policy, exceptions);
  const probes = typoProbes(scopeId, budgets);
  const keys = new Set([...probes.values()].flatMap((probe) => probe.keys));
  const candidates = keys.size === 0 ? [] : yield* lookupTypoCandidates(source, [...keys]);
  const verified = verifyProbes(probes, candidates, { exceptions, lexicon, prefix: policy.prefix });
  return [...budgets.keys()].map((normalized): TypoTokenExpansion => ({
    terms: rankTypoTerms(verified.get(normalized) ?? []),
    token: normalized,
  }));
});

/**
 * Frequency maintenance of a changed entry: every key in `added` gains one document, every key in
 * `removed` loses one. Works on terms and on stored term ids alike.
 */
export const diffTypoTerms = <Key extends number | string>(
  previous: readonly Key[],
  next: readonly Key[],
): TypoFrequencyDiff<Key> => {
  const before = new Set(previous);
  const after = new Set(next);
  return {
    added: [...after].filter((key) => !before.has(key)),
    removed: [...before].filter((key) => !after.has(key)),
  };
};

/** Document frequency gained by each term over the documents of one staged page. */
export const countTypoTerms = (documents: readonly (readonly string[])[]): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  for (const terms of documents) {
    for (const term of new Set(terms)) {
      counts.set(term, (counts.get(term) ?? 0) + 1);
    }
  }
  return counts;
};
