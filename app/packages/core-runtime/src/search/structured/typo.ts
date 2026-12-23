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

const codePointLength = (text: string): number =>
  /[\u{10000}-\u{10FFFF}]/u.test(text) ? lexicalCodePoints(text).length : text.length;

/** Vocabulary rule: a folded letters-only token of 5 to 32 code points. */
export const isTypoVocabularyToken = (token: LexicalToken): boolean => {
  if (!token.expandable) {
    return false;
  }
  const length = codePointLength(token.normalized);
  return length >= STRUCTURED_TYPO_MIN_CODE_POINTS && length <= STRUCTURED_TYPO_MAX_CODE_POINTS;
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
      // Deleting any copy in one run gives the same result. Slice by UTF-16 offsets but advance
      // by code point, and iterate the new string again at the next depth.
      let offset = 0;
      let previous: string | undefined;
      for (const point of value) {
        if (point !== previous) {
          next.add(value.slice(0, offset) + value.slice(offset + point.length));
        }
        previous = point;
        offset += point.length;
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

/** ASCII code points are their UTF-8 bytes. Avoid allocating an encoded array for every ASCII delete. */
const fnv1a = (state: FnvState, text: string): FnvState => {
  let { high, low } = state;
  const bytes = /\P{ASCII}/u.test(text) ? utf8ToBytes(text) : undefined;
  const length = bytes?.length ?? text.length;
  for (let index = 0; index < length; index += 1) {
    const byte = bytes?.[index] ?? text.codePointAt(index) ?? 0;
    const lowByte = low % BYTE_RANGE;
    const mixed = low - lowByte + xorByte(lowByte, byte);
    // Every intermediate stays below 2^43, so each product and sum is exact.
    const product = mixed * FNV_PRIME_LOW;
    const carry = Math.floor(product / UINT32_RANGE);
    const upper = high * FNV_PRIME_LOW + mixed * FNV_PRIME_HIGH_FACTOR + carry;
    high = upper - Math.floor(upper / UINT32_RANGE) * UINT32_RANGE;
    low = product - carry * UINT32_RANGE;
  }
  return { high, low };
};

/** The state after the scope id and the separator: every key of one scope starts from it. */
const scopeKeyState = (scopeId: string): FnvState => fnv1a(FNV_OFFSET_BASIS, `${scopeId}${TYPO_KEY_SALT_SEPARATOR}`);

/** The key of a delete string from its scope state, reinterpreted as a signed int64 for SQL `bigint`. */
const keyFrom = (scope: FnvState, deleteString: string): bigint => {
  const { high, low } = fnv1a(scope, deleteString);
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
  const keys = new Set<bigint>();
  for (const value of deleteStrings) {
    keys.add(keyFrom(scope, value));
  }
  return [...keys];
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
  const prefix =
    normalized.length <= STRUCTURED_TYPO_MAX_CODE_POINTS
      ? normalized
      : lexicalCodePoints(normalized).slice(0, STRUCTURED_TYPO_MAX_CODE_POINTS).join('');
  return distinctKeys(scopeId, typoDeleteStrings(prefix, budget));
};

const compareTypoTerms = (left: TypoTerm, right: TypoTerm): number =>
  left.distance - right.distance ||
  right.documentFrequency - left.documentFrequency ||
  compareCoreSearchText(left.term, right.term);

/** A distinct dictionary term, split into code points once for every token it is verified against. */
interface TypoVocabularyTerm {
  readonly points: readonly string[];
  readonly term: string;
}

/** A term verified for one token, before any frequency is known. */
interface TypoMatch {
  readonly distance: 1 | 2;
  readonly term: string;
}

/** Distinct dictionary terms by code point length: a token is compared only with terms within its budget. */
const termsByLength = (terms: Iterable<string>): ReadonlyMap<number, readonly TypoVocabularyTerm[]> => {
  const byLength = new Map<number, TypoVocabularyTerm[]>();
  for (const term of new Set(terms)) {
    const points = lexicalCodePoints(term);
    const sameLength = byLength.get(points.length) ?? [];
    sameLength.push({ points, term });
    byLength.set(points.length, sameLength);
  }
  return byLength;
};

interface TypoVerification {
  readonly budget: TypoDeletions;
  readonly candidates: ReadonlyMap<number, readonly TypoVocabularyTerm[]>;
  readonly exceptions: ReadonlySet<string>;
  readonly lexicon: MorphologyLexicon | undefined;
  readonly normalized: string;
  readonly prefix: boolean;
}

/**
 * Every dictionary term within the budget of one token, uncut and without a frequency; none when
 * the token itself is a typo exception (a protected original). Otherwise a term at distance 1 to
 * the budget by exact optimal-string-alignment distance, not a typo exception (a protected
 * target), not a term an earlier mechanism already matches (with `prefix` on, a term that starts
 * with the token; with a `lexicon`, a term that shares an attested lexeme with it).
 */
const verifyTypoTerms = (input: TypoVerification): readonly TypoMatch[] => {
  const { budget, candidates, exceptions, lexicon, normalized, prefix } = input;
  // A protected original is never corrected, whatever budget the caller passes.
  if (exceptions.has(normalized)) {
    return [];
  }
  const points = lexicalCodePoints(normalized);
  const lexemes = new Set(lexicon?.lookup(normalized));
  const inflects = (term: string): boolean =>
    lexemes.size > 0 && lexicon !== undefined && lexicon.lookup(term).some((lexeme) => lexemes.has(lexeme));
  const verified: TypoMatch[] = [];
  for (let length = points.length - budget; length <= points.length + budget; length += 1) {
    for (const candidate of candidates.get(length) ?? []) {
      const { term } = candidate;
      if (!exceptions.has(term) && !(prefix && term.startsWith(normalized))) {
        const distance = boundedCodePointEditDistance(points, candidate.points, budget);
        if ((distance === 1 || distance === 2) && !inflects(term)) {
          verified.push({ distance, term });
        }
      }
    }
  }
  return verified;
};

/**
 * The best K of the verified terms of one token: a term no counted document carries (absent from
 * `frequencies`, or zero) takes no place; then distance ascending, document frequency descending,
 * term in code point order.
 */
const rankTypoTerms = (
  matches: readonly TypoMatch[],
  frequencies: ReadonlyMap<string, number>,
): readonly TypoTerm[] => {
  const ranked: TypoTerm[] = [];
  for (const { distance, term } of matches) {
    const documentFrequency = frequencies.get(term) ?? 0;
    if (documentFrequency <= 0 || Number.isNaN(documentFrequency)) {
      continue;
    }
    const candidate: TypoTerm = { distance, documentFrequency, term };
    let position = 0;
    for (const existing of ranked) {
      if (compareTypoTerms(candidate, existing) >= 0) {
        position += 1;
      } else {
        break;
      }
    }
    if (position < STRUCTURED_TYPO_TERMS_PER_TOKEN) {
      ranked.splice(position, 0, candidate);
      if (ranked.length > STRUCTURED_TYPO_TERMS_PER_TOKEN) {
        ranked.pop();
      }
    }
  }
  return ranked;
};

/** The largest reported frequency of each distinct term. */
const frequenciesOf = (candidates: readonly TypoCandidate[]): ReadonlyMap<string, number> => {
  const frequencies = new Map<string, number>();
  for (const { documentFrequency, term } of candidates) {
    frequencies.set(term, Math.max(frequencies.get(term) ?? documentFrequency, documentFrequency));
  }
  return frequencies;
};

interface TypoProbe {
  readonly budget: TypoDeletions;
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

/** The verified terms of every probing token over the discovered dictionary terms, uncut. */
const verifyProbes = (
  probes: ReadonlyMap<string, TypoProbe>,
  terms: Iterable<string>,
  context: Pick<TypoVerification, 'exceptions' | 'lexicon' | 'prefix'>,
): ReadonlyMap<string, readonly TypoMatch[]> => {
  const byLength = termsByLength(terms);
  return new Map(
    [...probes].map(([normalized, { budget }]) => [
      normalized,
      verifyTypoTerms({ ...context, budget, candidates: byLength, normalized }),
    ]),
  );
};

/** The verified terms of every probing token and the frequencies they are ranked on. */
interface TypoDiscovery {
  readonly frequencies: ReadonlyMap<string, number>;
  readonly verified: ReadonlyMap<string, readonly TypoMatch[]>;
}

/**
 * Discovery, verification and frequency of one read. A public slice's one lookup reports each
 * term with its slice frequency. A staff corpus first discovers the dictionary terms the keys
 * reach, without a frequency; every reached term is verified for every probing token; only the
 * distinct union of the verified terms is counted over the caller-visible population, and nothing
 * is counted when no term survives. A term verification rejects (exact, prefix, protected or
 * inflected) never reaches the visible frequency.
 */
const discoverTypoTerms = Effect.fn('CoreSearch.structured.discoverTypoTerms')(function* discoverTypoTerms(
  typo: TypoCandidateSource,
  probes: ReadonlyMap<string, TypoProbe>,
  context: Pick<TypoVerification, 'exceptions' | 'lexicon' | 'prefix'>,
): Effect.fn.Return<TypoDiscovery, CoreSearchProjectionUnavailableError> {
  const allKeys = new Set<bigint>();
  for (const probe of probes.values()) {
    for (const key of probe.keys) {
      allKeys.add(key);
    }
  }
  const keys = [...allKeys];
  if (keys.length === 0) {
    return { frequencies: new Map(), verified: new Map() };
  }
  if (typo.mode === 'public') {
    const frequencies = frequenciesOf(yield* typo.source.lookup(keys));
    return { frequencies, verified: verifyProbes(probes, frequencies.keys(), context) };
  }
  const verified = verifyProbes(probes, yield* typo.source.lookupTerms(keys), context);
  const survivorTerms = new Set<string>();
  for (const matches of verified.values()) {
    for (const { term } of matches) {
      survivorTerms.add(term);
    }
  }
  const survivors = [...survivorTerms].toSorted(compareCoreSearchText);
  const counted = survivors.length === 0 ? [] : yield* typo.source.countVisible(survivors);
  return { frequencies: frequenciesOf(counted), verified };
});

/**
 * Typo terms of the original query tokens with one discovery for all of them. A token without a
 * typo budget (too short, not letters only, an exception, typo disabled) is absent from the result.
 * A budgeted token that does not probe has no terms and is never verified against candidates: one
 * too long to reach a vocabulary term or one after the first eight that probe. Nothing is looked up
 * when no token probes. `lexicon` is the morphology lexicon of the query, absent when morphology
 * does not apply; it is used only when the policy enables morphology.
 *
 * Every candidate is verified by exact distance before anything is counted or cut; protected
 * originals (an exception has no budget) and protected targets (an exception is never a term) take
 * no place. The K cut ranks on the slice frequencies of a public slice, and on the caller-visible
 * counts of the verified terms of a staff corpus (`discoverTypoTerms`).
 */
export const expandTypoTokens = Effect.fn('CoreSearch.structured.expandTypoTokens')(function* expandTypoTokens(input: {
  readonly exceptions: ReadonlySet<string>;
  readonly lexicon?: MorphologyLexicon | undefined;
  readonly policy: LexicalPolicy;
  readonly scopeId: string;
  /** The public slice dictionary, or for a staff read the term discovery and the caller-visible count. */
  readonly source: TypoCandidateSource;
  readonly tokens: readonly LexicalToken[];
}) {
  const { exceptions, policy, scopeId, source, tokens } = input;
  const lexicon = policy.morphology.kind === 'enabled' ? input.lexicon : undefined;
  const budgets = typoBudgets(tokens, policy, exceptions);
  const probes = typoProbes(scopeId, budgets);
  const { frequencies, verified } = yield* discoverTypoTerms(source, probes, {
    exceptions,
    lexicon,
    prefix: policy.prefix,
  });
  return [...budgets.keys()].map((normalized): TypoTokenExpansion => ({
    terms: rankTypoTerms(verified.get(normalized) ?? [], frequencies),
    token: normalized,
  }));
});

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
