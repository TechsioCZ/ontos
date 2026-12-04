import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

import { Effect } from 'effect';

import type { LexicalPolicy } from '../lexical/contracts.ts';
import { typoBudget } from '../lexical/match.ts';
import { boundedLexicalEditDistance } from '../lexical/text.ts';
import type { LexicalToken } from '../lexical/text.ts';
import { compareCoreSearchText } from './contracts.ts';
import {
  STRUCTURED_TYPO_LONG_CODE_POINTS,
  STRUCTURED_TYPO_MAX_CODE_POINTS,
  STRUCTURED_TYPO_MIN_CODE_POINTS,
  STRUCTURED_TYPO_TERMS_PER_TOKEN,
} from './model.ts';
import type { MorphologyLexicon, TypoCandidate, TypoCandidateSource } from './model.ts';

/*
 * Symmetric-delete typo expansion. If the optimal-string-alignment distance of two strings is at
 * most k, both reach a common string by at most k deletions. The index stores, per vocabulary term,
 * the keys of its delete strings; a query token probes with the keys of its own delete strings and
 * every returned term is verified with the real distance, which also removes key collisions.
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
const TYPO_KEY_BYTES = 8;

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

const codePoints = (text: string): readonly string[] => text.match(/./gsu) ?? [];
const codePointLength = (text: string): number => codePoints(text).length;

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
      const points = codePoints(value);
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
 * Scope-salted key of one delete string: the first 8 bytes of
 * `sha256(scopeId + U+0000 + deleteString)` as a signed big-endian int64. `scopeId` is the decimal
 * scope id, so equal strings of two slices never share a key.
 */
export const typoDeleteKey = (scopeId: string, deleteString: string): bigint => {
  const digest = sha256(utf8ToBytes(`${scopeId}${TYPO_KEY_SALT_SEPARATOR}${deleteString}`));
  return new DataView(digest.buffer, digest.byteOffset, TYPO_KEY_BYTES).getBigInt64(0);
};

const distinctKeys = (scopeId: string, deleteStrings: readonly string[]): readonly bigint[] => [
  ...new Set(deleteStrings.map((deleteString) => typoDeleteKey(scopeId, deleteString))),
];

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
  const prefix = codePoints(normalized).slice(0, STRUCTURED_TYPO_MAX_CODE_POINTS).join('');
  return distinctKeys(scopeId, typoDeleteStrings(prefix, budget));
};

const compareTypoTerms = (left: TypoTerm, right: TypoTerm): number =>
  left.distance - right.distance ||
  right.documentFrequency - left.documentFrequency ||
  compareCoreSearchText(left.term, right.term);

/**
 * Verifies lookup candidates against one query token and keeps the best K: distance ascending,
 * document frequency descending, term in code point order. A term is kept only when its distance
 * is between 1 and the budget, it is live in the slice and it is not a typo exception. A term an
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
}): readonly TypoTerm[] => {
  const { budget, candidates, exceptions, lexicon, normalized, prefix } = input;
  const lexemes = new Set(lexicon?.lookup(normalized));
  const inflects = (term: string): boolean =>
    lexemes.size > 0 && lexicon !== undefined && lexicon.lookup(term).some((lexeme) => lexemes.has(lexeme));
  const verified = new Map<string, TypoTerm>();
  for (const candidate of candidates) {
    const known = verified.get(candidate.term);
    const live = candidate.documentFrequency > 0 && !exceptions.has(candidate.term);
    const direct = prefix && candidate.term.startsWith(normalized);
    if (live && !direct && (known === undefined || known.documentFrequency < candidate.documentFrequency)) {
      const distance = boundedLexicalEditDistance(normalized, candidate.term, budget);
      if ((distance === 1 || distance === 2) && !inflects(candidate.term)) {
        verified.set(candidate.term, {
          distance,
          documentFrequency: candidate.documentFrequency,
          term: candidate.term,
        });
      }
    }
  }
  return [...verified.values()].toSorted(compareTypoTerms).slice(0, STRUCTURED_TYPO_TERMS_PER_TOKEN);
};

/** Probe keys of the first `TYPO_MAX_PROBE_TOKENS` budgeted tokens that probe, in token order. */
const typoProbes = (scopeId: string, budgets: ReadonlyMap<string, 1 | 2>): ReadonlyMap<string, readonly bigint[]> => {
  const probes = new Map<string, readonly bigint[]>();
  for (const [normalized, budget] of budgets) {
    if (probes.size === TYPO_MAX_PROBE_TOKENS) {
      break;
    }
    const keys = typoQueryKeys(scopeId, normalized, budget);
    if (keys.length > 0) {
      probes.set(normalized, keys);
    }
  }
  return probes;
};

/**
 * Typo terms of the original query tokens with one lookup for all of them. A token without a typo
 * budget (too short, not letters only, an exception, typo disabled) is absent from the result. A
 * budgeted token that does not probe has no terms and is never verified against candidates: one
 * too long to reach a vocabulary term or one after the first
 * eight that probe. The lookup is skipped when no token probes. `lexicon` is the morphology
 * lexicon of the query, absent when morphology does not apply; it is used only when the
 * policy enables morphology.
 */
export const expandTypoTokens = Effect.fn('CoreSearch.structured.expandTypoTokens')(function* expandTypoTokens(input: {
  readonly exceptions: ReadonlySet<string>;
  readonly lexicon?: MorphologyLexicon | undefined;
  readonly policy: LexicalPolicy;
  readonly scopeId: string;
  readonly source: TypoCandidateSource;
  readonly tokens: readonly LexicalToken[];
}) {
  const { exceptions, policy, scopeId, source, tokens } = input;
  const lexicon = policy.morphology.kind === 'enabled' ? input.lexicon : undefined;
  const budgets = new Map<string, 1 | 2>();
  for (const token of tokens) {
    const budget = typoBudget(token, policy, exceptions);
    if (budget !== 0) {
      budgets.set(token.normalized, budget);
    }
  }
  const probes = typoProbes(scopeId, budgets);
  const keys = new Set([...probes.values()].flat());
  const candidates = keys.size === 0 ? [] : yield* source.lookup([...keys]);
  return [...budgets].map(([normalized, budget]): TypoTokenExpansion => ({
    terms: probes.has(normalized)
      ? selectTypoTerms({ budget, candidates, exceptions, lexicon, normalized, prefix: policy.prefix })
      : [],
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
