import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import type { LexicalPolicy } from '../../src/search/lexical/contracts.ts';
import { typoBudget } from '../../src/search/lexical/match.ts';
import { boundedLexicalEditDistance, tokenizeLexicalText } from '../../src/search/lexical/text.ts';
import type {
  MorphologyLexicon,
  TypoCandidate,
  TypoCandidateSource,
  TypoPublicCandidateSource,
} from '../../src/search/structured/model.ts';
import {
  countTypoTerms,
  expandTypoTokens,
  isTypoProbeToken,
  isTypoVocabularyToken,
  typoDeleteKey,
  typoDeleteStrings,
  typoIndexDeletions,
  typoIndexKeys,
  typoQueryKeys,
  TYPO_MAX_KEYS_PER_TOKEN,
  TYPO_MAX_PROBE_TOKENS,
} from '../../src/search/structured/typo.ts';

const scopeId = '7';
type PublicTypoSource = Extract<TypoCandidateSource, { readonly mode: 'public' }>;
const policy: LexicalPolicy = {
  morphology: { kind: 'disabled' },
  prefix: true,
  synonyms: false,
  typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
};
const none: ReadonlySet<string> = new Set();
const tokensOf = (text: string) => tokenizeLexicalText(text);

/** In-memory slice dictionary with the exact contract of the SQL lookup: any shared key. */
const makeSource = (scope: string, vocabulary: ReadonlyMap<string, number>) => {
  const calls: (readonly bigint[])[] = [];
  const rows = [...vocabulary].map(([term, documentFrequency]) => ({
    documentFrequency,
    keys: new Set(typoIndexKeys(scope, term)),
    term,
  }));
  const matching = (keys: readonly bigint[]): readonly TypoCandidate[] =>
    rows
      .filter((row) => keys.some((key) => row.keys.has(key)))
      .map(({ documentFrequency, term }): TypoCandidate => ({ documentFrequency, term }));
  const lookup: TypoPublicCandidateSource = {
    lookup: (keys) =>
      Effect.sync(() => {
        calls.push(keys);
        return matching(keys);
      }),
  };
  const source: PublicTypoSource = { mode: 'public', source: lookup };
  return { calls, source };
};

it('admits only letters-only tokens of 5 to 32 code points to the vocabulary', () => {
  const [short, minimum, code, accented] = tokensOf('mlék mléko mleko2 žluťoučký');
  expect([short, minimum, code, accented].map((token) => token !== undefined && isTypoVocabularyToken(token))).toEqual([
    false,
    true,
    false,
    true,
  ]);
  const [longest, tooLong] = tokensOf(`${'a'.repeat(32)} ${'a'.repeat(33)}`);
  expect(longest !== undefined && isTypoVocabularyToken(longest)).toBe(true);
  expect(tooLong !== undefined && isTypoVocabularyToken(tooLong)).toBe(false);
});

it('generates every distinct delete string by code point', () => {
  expect(typoDeleteStrings('mleko', 0)).toEqual(['mleko']);
  expect(typoDeleteStrings('mleko', 1)).toEqual(['mleko', 'leko', 'meko', 'mlko', 'mleo', 'mlek']);
  expect(typoDeleteStrings('aabb', 1)).toEqual(['aabb', 'abb', 'aab']);
  expect([...typoDeleteStrings('abcd', 2)].toSorted()).toEqual(
    ['ab', 'abc', 'abcd', 'abd', 'ac', 'acd', 'ad', 'bc', 'bcd', 'bd', 'cd'].toSorted(),
  );
  // A supplementary character is one deletion, never half a surrogate pair.
  expect(typoDeleteStrings('a\u{1F600}b', 1)).toEqual(['a\u{1F600}b', '\u{1F600}b', 'ab', 'a\u{1F600}']);
});

it('keeps repeated-run deletes distinct and bounded while preserving first-occurrence order', () => {
  expect(typoDeleteStrings('aaaabab', 2)).toEqual([
    'aaaabab',
    'aaabab',
    'aaaaab',
    'aaaabb',
    'aaaaba',
    'aabab',
    'aaaab',
    'aaabb',
    'aaaba',
    'aaaaa',
  ]);
  expect(typoDeleteStrings('a\u{1F600}\u{1F600}b', 2)).toEqual([
    'a\u{1F600}\u{1F600}b',
    '\u{1F600}\u{1F600}b',
    'a\u{1F600}b',
    'a\u{1F600}\u{1F600}',
    '\u{1F600}b',
    '\u{1F600}\u{1F600}',
    'ab',
    'a\u{1F600}',
  ]);
  expect(typoDeleteStrings('abcdef\uD800x\uDC00', 2)).toContain('abcdef');
  const repeated = 'a'.repeat(32);
  expect(typoDeleteStrings(repeated, 2)).toEqual([repeated, 'a'.repeat(31), 'a'.repeat(30)]);
  expect(typoIndexKeys(scopeId, repeated)).toEqual(
    typoDeleteStrings(repeated, 2).map((text) => typoDeleteKey(scopeId, text)),
  );
  expect(typoQueryKeys(scopeId, 'a'.repeat(34), 2)).toEqual(typoQueryKeys(scopeId, repeated, 2));
});

it('indexes one deletion below 9 code points and two from 9, within the design bound', () => {
  expect(typoIndexDeletions('mleko')).toBe(1);
  expect(typoIndexDeletions('abcdefgh')).toBe(1);
  expect(typoIndexDeletions('abcdefghi')).toBe(2);
  expect(typoIndexKeys(scopeId, 'abcdefgh')).toHaveLength(9);
  expect(typoIndexKeys(scopeId, 'abcdefghi')).toHaveLength(1 + 9 + 36);
  const longest = Array.from({ length: 32 }, (_, index) => String.fromCodePoint(0x1_00 + index)).join('');
  expect(typoQueryKeys(scopeId, longest, 2)).toHaveLength(529);
  expect(typoQueryKeys(scopeId, longest, 0)).toEqual([]);
});

const distinctPoints = (length: number): readonly string[] =>
  Array.from({ length }, (_, index) => String.fromCodePoint(0x1_00 + index));
const distinct = (length: number): string => distinctPoints(length).join('');

it('bounds long probes by the delete keys of their first 32 code points', () => {
  expect(TYPO_MAX_KEYS_PER_TOKEN).toBe(1 + 32 + 496);
  const keys = typoQueryKeys(scopeId, distinct(32), 2);
  expect(keys).toHaveLength(TYPO_MAX_KEYS_PER_TOKEN);
  expect(typoQueryKeys(scopeId, distinct(33), 2)).toEqual(keys);
  expect(typoQueryKeys(scopeId, distinct(34), 2)).toEqual(keys);
  expect(typoQueryKeys(scopeId, distinct(33), 1)).toHaveLength(33);
  expect(typoQueryKeys(scopeId, distinct(34), 1)).toEqual([]);
  expect(typoQueryKeys(scopeId, distinct(35), 2)).toEqual([]);
  expect(typoQueryKeys(scopeId, distinct(128), 2)).toEqual([]);
  expect([32, 33, 34, 35, 128].map((length) => isTypoProbeToken(distinct(length), 2))).toEqual([
    true,
    true,
    true,
    false,
    false,
  ]);
  expect([33, 34].map((length) => isTypoProbeToken(distinct(length), 1))).toEqual([true, false]);
  expect(isTypoProbeToken(distinct(32), 0)).toBe(false);
});

it('derives a scope-salted signed int64 key with FNV-1a', () => {
  // Reference values of an independent implementation (Python, arbitrary-precision integers) that
  // reproduces the published FNV-1a 64 vectors: signed int64 of fnv1a64(UTF-8(scope + U+0000 + text)).
  expect(typoDeleteKey(scopeId, 'mleko')).toBe(1_363_087_121_527_405_244n);
  expect(typoDeleteKey(scopeId, 'žluťoučký')).toBe(3_635_706_544_173_499_280n);
  expect(typoDeleteKey(scopeId, 'cokolada')).toBe(6_207_575_971_462_942_014n);
  expect(typoDeleteKey(scopeId, 'mlko')).toBe(-1_026_539_804_946_724_427n);
  expect(typoDeleteKey(scopeId, 'a')).toBe(3_798_946_917_712_832_409n);
  expect(typoDeleteKey(scopeId, 'kava')).toBe(-4_898_508_693_723_100_037n);
  expect(typoDeleteKey(scopeId, '')).toBe(572_509_140_609_700_834n);
  expect(typoDeleteKey(scopeId, 'a\u{1F600}b')).toBe(-7_610_073_899_324_370_702n);
  // The same string in another slice has another key.
  expect(typoDeleteKey('8', 'mleko')).toBe(6_476_905_671_978_819_149n);
  // The separator keeps scope 1 + "2xxxx" apart from scope 12 + "xxxx".
  expect(typoDeleteKey('1', '2xxxx')).toBe(6_417_107_248_195_951_282n);
  expect(typoDeleteKey('12', 'xxxx')).toBe(-8_320_241_060_308_930_434n);
  // The write side and the query side derive the same keys.
  const written = typoDeleteStrings('mleko', 1).map((text) => typoDeleteKey(scopeId, text));
  expect(typoIndexKeys(scopeId, 'mleko')).toEqual(written);
  expect(typoQueryKeys(scopeId, 'mleko', 1)).toEqual(written);
  // No key of one scope's term is a key of the same term in another scope.
  const other = new Set(typoIndexKeys('8', 'cokolada'));
  expect(typoIndexKeys(scopeId, 'cokolada').filter((key) => other.has(key))).toEqual([]);
});

const alphabet = ['a', 'b', 'c'];
const words = (length: number): readonly string[] =>
  length === 0 ? [''] : words(length - 1).flatMap((prefix) => alphabet.map((letter) => `${prefix}${letter}`));
// Medium terms (5 to 8 code points, one indexed deletion) and long terms (two indexed deletions).
const oracleVocabulary = [
  ...words(5),
  ...words(6).slice(0, 120),
  'abcabca',
  'abcabcab',
  'cbacbacb',
  'abcabcabc',
  'abcabcabca',
  'aabbccaabb',
  'cbacbacba',
];
// Long probes with budget 2 against medium terms that index one deletion only.
const asymmetricPairs: readonly (readonly [probe: string, term: string])[] = [
  ['abcabcaxy', 'abcabca'],
  ['abcabcabxy', 'abcabcab'],
  ['xbcabcabc', 'abcabcab'],
  ['abxabcaby', 'abcabcab'],
  ['cbacbxcbb', 'cbacbacb'],
  ['xcbacbacbx', 'cbacbacb'],
];
const oracleProbes = [
  ...words(5).slice(0, 40),
  ...words(6).slice(100, 140),
  'abcabcabc',
  'abcbacabc',
  'abcabcab',
  'abcabcabx',
  'abcabcabcab',
  'aabbccabab',
  'cbacbacbaa',
  'bcacbacba',
  ...asymmetricPairs.map(([probe]) => probe),
];
const budgetOf = (probe: string): 0 | 1 | 2 => {
  const [token] = tokensOf(probe);
  return token === undefined ? 0 : typoBudget(token, policy, none);
};

/**
 * The terms the production expansion selects for one query token when the lookup answers exactly
 * `candidates`: verification and ranking as every read runs them, prefix off.
 */
const selectedTerms = (
  normalized: string,
  candidates: readonly TypoCandidate[],
  options: { readonly exceptions?: ReadonlySet<string>; readonly typo?: LexicalPolicy['typo'] } = {},
) =>
  expandTypoTokens({
    exceptions: options.exceptions ?? none,
    policy: { ...policy, prefix: false, typo: options.typo ?? policy.typo },
    scopeId,
    source: { mode: 'public', source: { lookup: () => Effect.succeed(candidates) } },
    tokens: tokensOf(normalized),
  }).pipe(Effect.map((expansions) => expansions.flatMap(({ terms }) => terms)));

/** Unbounded optimal string alignment distance, written independently of the engine. */
const oracleDistance = (left: string, right: string): number => {
  const rows = Array.from({ length: left.length + 1 }, (_, row) =>
    Array.from({ length: right.length + 1 }, (__, column) => (row === 0 ? column : row)),
  );
  const at = (row: number, column: number): number => rows[row]?.[column] ?? 0;
  for (let row = 1; row <= left.length; row += 1) {
    for (let column = 1; column <= right.length; column += 1) {
      const same = left[row - 1] === right[column - 1];
      const swapped =
        row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1];
      const target = rows[row];
      if (target !== undefined) {
        target[column] = Math.min(
          at(row - 1, column) + 1,
          at(row, column - 1) + 1,
          at(row - 1, column - 1) + (same ? 0 : 1),
          swapped ? at(row - 2, column - 2) + 1 : Number.POSITIVE_INFINITY,
        );
      }
    }
  }
  return at(left.length, right.length);
};

it('reaches through shared keys every term the bounded distance accepts', () => {
  const indexed = oracleVocabulary.map((term) => ({ keys: new Set(typoIndexKeys(scopeId, term)), term }));
  const missed: string[] = [];
  let accepted = 0;
  for (const probe of oracleProbes) {
    const budget = budgetOf(probe);
    const keys = typoQueryKeys(scopeId, probe, budget);
    for (const { keys: termKeys, term } of indexed) {
      const distance = boundedLexicalEditDistance(probe, term, budget);
      if (distance !== undefined) {
        accepted += 1;
        if (!keys.some((key) => termKeys.has(key))) {
          missed.push(`${probe}~${term}`);
        }
      }
    }
  }
  expect(missed).toEqual([]);
  expect(accepted).toBeGreaterThan(200);

  // The asymmetric case by name: budget 2 on the query side, one indexed deletion on the term side.
  expect(
    asymmetricPairs.map(([probe, term]) => [budgetOf(probe), typoIndexDeletions(term), oracleDistance(probe, term)]),
  ).toEqual(asymmetricPairs.map(() => [2, 1, 2]));
  expect(
    asymmetricPairs.map(([probe, term]) => {
      const termKeys = new Set(typoIndexKeys(scopeId, term));
      return typoQueryKeys(scopeId, probe, 2).some((key) => termKeys.has(key));
    }),
  ).toEqual(asymmetricPairs.map(() => true));
});

it.effect('selects from the shared-key candidates exactly the ranked, capped terms of a distance oracle', () =>
  Effect.gen(function* oracleSelection() {
    const vocabulary = new Map(oracleVocabulary.map((term, index) => [term, (index % 7) + 1]));
    const rows = [...vocabulary].map(([term, documentFrequency]) => ({
      documentFrequency,
      keys: new Set(typoIndexKeys(scopeId, term)),
      term,
    }));
    const sharing = (probe: string): readonly TypoCandidate[] => {
      const keys = typoQueryKeys(scopeId, probe, budgetOf(probe));
      return rows
        .filter((row) => keys.some((key) => row.keys.has(key)))
        .map(({ documentFrequency, term }): TypoCandidate => ({ documentFrequency, term }));
    };
    const expected = (probe: string) =>
      [...vocabulary]
        .map(([term, documentFrequency]) => ({ distance: oracleDistance(probe, term), documentFrequency, term }))
        .filter(({ distance }) => distance >= 1 && distance <= budgetOf(probe))
        .toSorted(
          (left, right) =>
            left.distance - right.distance ||
            right.documentFrequency - left.documentFrequency ||
            (left.term < right.term ? -1 : 1),
        )
        .slice(0, 6);
    const select = (probe: string) => selectedTerms(probe, sharing(probe));
    const selections = yield* Effect.all(
      oracleProbes.map((probe) => select(probe).pipe(Effect.map((selected) => [probe, selected] as const))),
    );
    expect(selections).toEqual(oracleProbes.map((probe) => [probe, expected(probe)] as const));
    // The cap is exercised and so is the room below it.
    expect(oracleProbes.some((probe) => expected(probe).length === 6)).toBe(true);
    expect(oracleProbes.some((probe) => expected(probe).length > 0 && expected(probe).length < 6)).toBe(true);

    // A shared key is not a match: `aaaab` and `baaaa` meet in `aaaa` but are two edits apart.
    expect(budgetOf('aaaab')).toBe(1);
    expect(oracleDistance('aaaab', 'baaaa')).toBe(2);
    expect(sharing('aaaab').map(({ term }) => term)).toContain('baaaa');
    expect(yield* selectedTerms('aaaab', [{ documentFrequency: 99, term: 'baaaa' }])).toEqual([]);
    // Unverified lookup rows would differ from the oracle for many probes, not only this one.
    const falsePositives = oracleProbes.flatMap((probe) =>
      sharing(probe).filter(({ term }) => term !== probe && oracleDistance(probe, term) > budgetOf(probe)),
    );
    expect(falsePositives.length).toBeGreaterThan(20);
  }),
);

it.effect('verifies distance, drops exceptions and dead terms, and ranks by distance, frequency, bytes', () =>
  Effect.gen(function* verification() {
    // In order: the token itself (distance 0), distance 2 over budget 1, three real typos, a term
    // retired from the slice, an invalid count, an exception, an unrelated key collision, a duplicate row of lower frequency.
    const candidates: readonly TypoCandidate[] = [
      { documentFrequency: 50, term: 'mleko' },
      { documentFrequency: 3, term: 'mlekem' },
      { documentFrequency: 9, term: 'mleka' },
      { documentFrequency: 9, term: 'mleku' },
      { documentFrequency: 40, term: 'mlekو' },
      { documentFrequency: 0, term: 'mlekx' },
      { documentFrequency: Number.NaN, term: 'mlekz' },
      { documentFrequency: 99, term: 'mleky' },
      { documentFrequency: 99, term: 'kolac' },
      { documentFrequency: 2, term: 'mleka' },
    ];
    expect(yield* selectedTerms('mleko', candidates, { exceptions: new Set(['mleky']) })).toEqual([
      { distance: 1, documentFrequency: 40, term: 'mlekو' },
      { distance: 1, documentFrequency: 9, term: 'mleka' },
      { distance: 1, documentFrequency: 9, term: 'mleku' },
    ]);
    expect(yield* selectedTerms('mleko', candidates, { typo: { kind: 'disabled' } })).toEqual([]);
  }),
);

it.effect('separates real edits from equal-multiset and same-key candidates across both budgets', () =>
  Effect.gen(function* boundedEdits() {
    // Long token (budget 2): two disjoint transpositions and edits within a shared prefix or suffix
    // are real matches; the reversed anagram shares every code point and is not.
    const long: readonly TypoCandidate[] = [
      { documentFrequency: 3, term: 'bacdefgihj' },
      { documentFrequency: 2, term: 'bacdefghij' },
      { documentFrequency: 5, term: 'abcdefghij' },
      { documentFrequency: 4, term: 'abcdefgh' },
      { documentFrequency: 1, term: 'abcdefghijk' },
      { documentFrequency: 9, term: 'jihgfedcba' },
    ];
    expect(yield* selectedTerms('abcdefghij', long)).toEqual([
      { distance: 1, documentFrequency: 2, term: 'bacdefghij' },
      { distance: 1, documentFrequency: 1, term: 'abcdefghijk' },
      { distance: 2, documentFrequency: 4, term: 'abcdefgh' },
      { distance: 2, documentFrequency: 3, term: 'bacdefgihj' },
    ]);
    // Medium token (budget 1): a transposition and an insertion match, the exact term and an
    // anagram do not.
    const medium: readonly TypoCandidate[] = [
      { documentFrequency: 5, term: 'melko' },
      { documentFrequency: 4, term: 'mleka' },
      { documentFrequency: 9, term: 'kolme' },
      { documentFrequency: 3, term: 'mlekoo' },
      { documentFrequency: 6, term: 'mleko' },
    ];
    expect(yield* selectedTerms('mleko', medium)).toEqual([
      { distance: 1, documentFrequency: 5, term: 'melko' },
      { distance: 1, documentFrequency: 4, term: 'mleka' },
      { distance: 1, documentFrequency: 3, term: 'mlekoo' },
    ]);
  }),
);

const selectMleko = (exceptions: ReadonlySet<string>) =>
  selectedTerms('mleko', [{ documentFrequency: 5, term: 'mleka' }], { exceptions });

it.effect('gives a protected original no correction, even when the caller passes a budget', () =>
  Effect.gen(function* protectedOriginal() {
    expect(yield* selectMleko(new Set(['mleko']))).toEqual([]);
    // Without the exception the live candidate qualifies.
    expect(yield* selectMleko(none)).toEqual([{ distance: 1, documentFrequency: 5, term: 'mleka' }]);
  }),
);

it.effect('rejects a key collision by exact distance and keeps the winners', () =>
  Effect.gen(function* collisions() {
    const { source } = makeSource(
      scopeId,
      new Map([
        ['mleka', 4],
        ['mleku', 2],
      ]),
    );
    // A collision answers far terms for the probe keys, however frequent.
    const colliding: PublicTypoSource = {
      mode: 'public',
      source: {
        lookup: (keys) =>
          source.source
            .lookup(keys)
            .pipe(
              Effect.map((candidates) => [
                ...candidates,
                { documentFrequency: 999, term: 'kolac' },
                { documentFrequency: 999, term: 'mlekarna' },
              ]),
            ),
      },
    };
    const run = (typo: PublicTypoSource) =>
      expandTypoTokens({ exceptions: none, policy, scopeId, source: typo, tokens: tokensOf('mleko') });
    const winners = [
      {
        terms: [
          { distance: 1, documentFrequency: 4, term: 'mleka' },
          { distance: 1, documentFrequency: 2, term: 'mleku' },
        ],
        token: 'mleko',
      },
    ];
    expect(yield* run(source)).toEqual(winners);
    expect(yield* run(colliding)).toEqual(winners);
  }),
);

it.effect('ranks distance before frequency, code points before UTF-16 units, and caps at six', () =>
  Effect.gen(function* ranking() {
    // A nine code point token takes budget 2. Distances in order: 2, 1, 1 (supplementary), 1 (BMP
    // above the surrogates), 1, 1, 2, 2.
    const candidates: readonly TypoCandidate[] = [
      { documentFrequency: 500, term: 'cokoladkaaa' },
      { documentFrequency: 1, term: 'cokoladky' },
      { documentFrequency: 1, term: 'cokoladk\u{1F600}' },
      { documentFrequency: 1, term: 'cokoladkＡ' },
      { documentFrequency: 7, term: 'cokoladk' },
      { documentFrequency: 7, term: 'cokoladkax' },
      { documentFrequency: 400, term: 'cokolxdkx' },
      { documentFrequency: 300, term: 'cokoxxdka' },
    ];
    expect(budgetOf('cokoladka')).toBe(2);
    const selected = yield* selectedTerms('cokoladka', candidates);
    expect(selected.map(({ distance, term }) => `${distance}:${term}`)).toEqual([
      '1:cokoladk',
      '1:cokoladkax',
      '1:cokoladky',
      '1:cokoladkＡ',
      '1:cokoladk\u{1F600}',
      '2:cokoladkaaa',
    ]);
  }),
);

it.effect('expands all budgeted tokens with one lookup scoped to the slice', () =>
  Effect.gen(function* expands() {
    const vocabulary = new Map([
      ['mleko', 12],
      ['mleka', 4],
      ['cokolada', 30],
      ['cokolady', 8],
      ['kakao', 5],
      ['mlyn', 100],
    ]);
    const { calls, source } = makeSource(scopeId, vocabulary);
    const tokens = tokensOf('mléko čokoladda kava ab12c mleko');
    const expansion = yield* expandTypoTokens({
      exceptions: none,
      policy,
      scopeId,
      source,
      tokens,
    });
    expect(expansion).toEqual([
      { terms: [{ distance: 1, documentFrequency: 4, term: 'mleka' }], token: 'mleko' },
      {
        terms: [
          { distance: 1, documentFrequency: 30, term: 'cokolada' },
          { distance: 2, documentFrequency: 8, term: 'cokolady' },
        ],
        token: 'cokoladda',
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(new Set(calls[0]).size).toBe(calls[0]?.length);

    // The same vocabulary indexed under another scope shares no key: hidden slices cannot answer.
    const foreign = makeSource('8', vocabulary);
    const isolated = yield* expandTypoTokens({
      exceptions: none,
      policy,
      scopeId,
      source: foreign.source,
      tokens,
    });
    expect(isolated.map(({ terms }) => terms)).toEqual([[], []]);
  }),
);

it.effect('gives exceptions and disabled typo no budget and then skips the lookup', () =>
  Effect.gen(function* skips() {
    const { calls, source } = makeSource(scopeId, new Map([['mleka', 4]]));
    const tokens = tokensOf('mleko');
    const excepted = yield* expandTypoTokens({
      exceptions: new Set(['mleko']),
      policy,
      scopeId,
      source,
      tokens,
    });
    const disabled = yield* expandTypoTokens({
      exceptions: none,
      policy: { ...policy, typo: { kind: 'disabled' } },
      scopeId,
      source,
      tokens,
    });
    const mediumOff = yield* expandTypoTokens({
      exceptions: none,
      policy: { ...policy, typo: { exceptions: [], kind: 'enabled', long: 2, medium: 0 } },
      scopeId,
      source,
      tokens,
    });
    expect([excepted, disabled, mediumOff]).toEqual([[], [], []]);
    expect(calls).toEqual([]);

    // An exception on the candidate side removes the term but keeps the token.
    const candidateException = yield* expandTypoTokens({
      exceptions: new Set(['mleka']),
      policy,
      scopeId,
      source,
      tokens,
    });
    expect(candidateException).toEqual([{ terms: [], token: 'mleko' }]);
  }),
);

it.effect('keeps prefix extensions of the token out of the six typo terms', () =>
  Effect.gen(function* prefixes() {
    // Six extensions the direct tier already matches by prefix, and one real typo of low frequency.
    const vocabulary = new Map([
      ['cokolada', 30],
      ['cokolady', 20],
      ['cokoladu', 15],
      ['cokolade', 10],
      ['cokoladi', 9],
      ['cokoladr', 8],
      ['cokolat', 1],
    ]);
    const { source } = makeSource(scopeId, vocabulary);
    const tokens = tokensOf('cokolad');
    const withPrefix = yield* expandTypoTokens({
      exceptions: none,
      policy,
      scopeId,
      source,
      tokens,
    });
    expect(withPrefix).toEqual([{ terms: [{ distance: 1, documentFrequency: 1, term: 'cokolat' }], token: 'cokolad' }]);

    // Without prefix matching the extensions are typos like any other and fill the cap.
    const withoutPrefix = yield* expandTypoTokens({
      exceptions: none,
      policy: { ...policy, prefix: false },
      scopeId,
      source,
      tokens,
    });
    expect(withoutPrefix.map(({ terms }) => terms.map(({ term }) => term))).toEqual([
      ['cokolada', 'cokolady', 'cokoladu', 'cokolade', 'cokoladi', 'cokoladr'],
    ]);
  }),
);

it.effect('probes the first eight tokens with one lookup and gives later tokens no typo terms', () =>
  Effect.gen(function* limits() {
    const eight = ['mleko', 'kakao', 'cokolada', 'jahoda', 'malina', 'boruvka', 'visen', 'hruska'];
    expect(eight).toHaveLength(TYPO_MAX_PROBE_TOKENS);
    const vocabulary = new Map([
      ['mleka', 4],
      ['svestky', 9],
    ]);
    const { calls, source } = makeSource(scopeId, vocabulary);
    const run = (text: string) =>
      expandTypoTokens({ exceptions: none, policy, scopeId, source, tokens: tokensOf(text) });
    const within = yield* run(eight.join(' '));
    expect(within.map(({ token }) => token)).toEqual(eight);
    expect(within[0]?.terms).toEqual([{ distance: 1, documentFrequency: 4, term: 'mleka' }]);
    expect(calls).toHaveLength(1);

    // Repeats, tokens without a budget and tokens that cannot probe take none of the eight places.
    const unreachable = 'abcdefgh'.repeat(16);
    const padded = yield* run(`${unreachable} ${eight.join(' ')} mleko kava ab12c`);
    expect(padded.map(({ token }) => token)).toEqual([unreachable, ...eight]);
    expect(padded.at(-1)?.token).toBe('hruska');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);

    // The ninth token is in reach of `svestky`, but it does not probe: the query still succeeds
    // with one lookup of the same keys, and the first eight keep their terms.
    const alone = yield* run('svestka');
    expect(alone).toEqual([{ terms: [{ distance: 1, documentFrequency: 9, term: 'svestky' }], token: 'svestka' }]);
    const nine = yield* run(`${eight.join(' ')} svestka`);
    expect(nine.map(({ token }) => token)).toEqual([...eight, 'svestka']);
    expect(nine[0]?.terms).toEqual([{ distance: 1, documentFrequency: 4, term: 'mleka' }]);
    expect(nine.at(-1)).toEqual({ terms: [], token: 'svestka' });
    expect(calls).toHaveLength(4);
    expect(calls[3]).toEqual(calls[0]);

    // Token order decides: first in the query, the same token probes and `hruska` does not.
    const reordered = yield* run(`svestka ${eight.join(' ')}`);
    expect(reordered[0]?.terms.map(({ term }) => term)).toEqual(['svestky']);
    expect(reordered.at(-1)).toEqual({ terms: [], token: 'hruska' });
  }),
);

it.effect('does not consult the source for tokens that are too long to probe', () =>
  Effect.gen(function* unreachable() {
    const { calls, source } = makeSource(scopeId, new Map([['mleka', 4]]));
    const run = (text: string) =>
      expandTypoTokens({ exceptions: none, policy, scopeId, source, tokens: tokensOf(text) });
    const impossible = 'abcdefgh'.repeat(16);
    const tooLong = 'abcdefg'.repeat(5);
    const skipped = yield* run(`${impossible} ${tooLong}`);
    expect(skipped).toEqual([
      { terms: [], token: impossible },
      { terms: [], token: tooLong },
    ]);
    expect(calls).toEqual([]);

    const mixed = yield* run(`mleko ${impossible} ${tooLong}`);
    expect(mixed).toEqual([
      { terms: [{ distance: 1, documentFrequency: 4, term: 'mleka' }], token: 'mleko' },
      { terms: [], token: impossible },
      { terms: [], token: tooLong },
    ]);
    expect(calls).toEqual([typoQueryKeys(scopeId, 'mleko', 1)]);
  }),
);

it.effect('preserves long insertion matches under both typo budgets', () =>
  Effect.gen(function* longInsertions() {
    const term = 'abcdefghijklmnopqrstuvwxyzabcdef';
    const documentFrequency = 3;
    const { source } = makeSource(scopeId, new Map([[term, documentFrequency]]));
    const run = (token: string, long: 1 | 2) =>
      expandTypoTokens({
        exceptions: none,
        policy: { ...policy, typo: { exceptions: [], kind: 'enabled', long, medium: 1 } },
        scopeId,
        source,
        tokens: tokensOf(token),
      });
    const oneInsertion = [`x${term}`, `${term.slice(0, 16)}x${term.slice(16)}`, `${term}x`];
    const twoInsertions = `x${term.slice(0, 16)}y${term.slice(16)}`;
    const probes = [...oneInsertion, twoInsertions];
    const distances = probes.map((token) => oracleDistance(token, term));
    expect(distances).toEqual([1, 1, 1, 2]);

    const budgetOne = yield* Effect.all(oneInsertion.map((token) => run(token, 1)));
    const budgetTwo = yield* Effect.all(probes.map((token) => run(token, 2)));
    expect(budgetTwo).toEqual(
      probes.map((token, index) => [{ terms: [{ distance: distances[index], documentFrequency, term }], token }]),
    );
    expect(budgetOne).toEqual(budgetTwo.slice(0, oneInsertion.length));
    expect(oneInsertion.every((token) => typoQueryKeys(scopeId, token, 1).length <= TYPO_MAX_KEYS_PER_TOKEN)).toBe(
      true,
    );
    expect(probes.every((token) => typoQueryKeys(scopeId, token, 2).length <= TYPO_MAX_KEYS_PER_TOKEN)).toBe(true);
  }),
);

const identity = Schema.decodeSync(MorphologyIdentitySchema)({
  analyzerId: 'test-adapter',
  analyzerVersion: '1',
  dictionaryId: 'test-dictionary',
  dictionaryVersion: '1',
});
const termsOf = (expansion: readonly { readonly terms: readonly { readonly term: string }[] }[]) =>
  expansion.map(({ terms }) => terms.map(({ term }) => term));

it.effect('keeps inflections of an attested token out of the six typo terms', () =>
  Effect.gen(function* inflections() {
    // Six attested inflections one edit from the query, frequent enough to fill the cap, and one
    // real misspelling of low frequency. `cokolata` is unknown to the lexicon.
    const vocabulary = new Map([
      ['cokolady', 90],
      ['cokolade', 80],
      ['cokoladu', 70],
      ['cokolado', 60],
      ['cokolad', 50],
      ['cokoladx', 40],
      ['cokolata', 1],
    ]);
    const forms = new Map<string, readonly number[]>([
      ['cokolada', [11, 42]],
      ['cokolady', [42]],
      ['cokolade', [42]],
      ['cokoladu', [42]],
      ['cokolado', [42]],
      ['cokolad', [42]],
      // Attested, but as another lexeme: still a typo term.
      ['cokoladx', [7]],
    ]);
    const lexicon: MorphologyLexicon = {
      identity,
      lookup: (folded) => forms.get(folded) ?? [],
    };
    const morphology: LexicalPolicy = {
      ...policy,
      morphology: { identity, kind: 'enabled' },
      prefix: false,
    };
    const { source } = makeSource(scopeId, vocabulary);
    const run = (text: string, queryPolicy: LexicalPolicy, queryLexicon?: MorphologyLexicon) =>
      expandTypoTokens({
        exceptions: none,
        lexicon: queryLexicon,
        policy: queryPolicy,
        scopeId,
        source,
        tokens: tokensOf(text),
      });
    expect(termsOf(yield* run('cokolada', morphology, lexicon))).toEqual([['cokoladx', 'cokolata']]);
    // Without morphology the inflections are typos like any other and push the misspelling out.
    const filled = [['cokolady', 'cokolade', 'cokoladu', 'cokolado', 'cokolad', 'cokoladx']];
    expect(termsOf(yield* run('cokolada', morphology))).toEqual(filled);
    expect(termsOf(yield* run('cokolada', { ...policy, prefix: false }, lexicon))).toEqual(filled);
    // An unattested query token has no lexeme to share.
    expect(termsOf(yield* run('cokolaga', morphology, lexicon))).toEqual([['cokolata']]);
    expect(termsOf(yield* run('cokolaty', morphology, lexicon))).toEqual([['cokolady', 'cokolata']]);
  }),
);

type StaffTypoSource = Extract<TypoCandidateSource, { readonly mode: 'staff' }>;

/** A lexicon lookup over attested forms. */
const lexemesOf =
  (forms: ReadonlyMap<string, readonly number[]>) =>
  (folded: string): readonly number[] =>
    forms.get(folded) ?? [];

/**
 * A staff dictionary with the contract of the SQL statements: discovery answers the terms sharing a
 * key and reads no frequency; the count answers the caller-visible frequency of exactly the named
 * terms (absent when no visible entry carries one). Every call is recorded.
 */
const makeStaffSource = (scope: string, dictionary: readonly string[], visible: ReadonlyMap<string, number>) => {
  const counted: (readonly string[])[] = [];
  const discovered: (readonly bigint[])[] = [];
  const rows = dictionary.map((term) => ({ keys: new Set(typoIndexKeys(scope, term)), term }));
  const reached = (keys: readonly bigint[]): readonly string[] => {
    const probed = new Set(keys);
    return rows.filter((row) => [...row.keys].some((key) => probed.has(key))).map(({ term }) => term);
  };
  const visibleCount = (term: string): readonly TypoCandidate[] => {
    const documentFrequency = visible.get(term) ?? 0;
    return documentFrequency > 0 ? [{ documentFrequency, term }] : [];
  };
  const source: StaffTypoSource = {
    mode: 'staff',
    source: {
      countVisible: (terms) =>
        Effect.sync(() => {
          counted.push(terms);
          return terms.flatMap(visibleCount);
        }),
      lookupTerms: (keys) =>
        Effect.sync(() => {
          discovered.push(keys);
          return reached(keys);
        }),
    },
  };
  return { counted, discovered, source };
};

it.effect('verifies every discovered staff term before the visible count, which counts only the survivors', () =>
  Effect.gen(function* verifiedBeforeCounted() {
    // Exact, prefix, protected and inflected neighbours, each far more frequent than the one real
    // misspelling, and six hidden-only misspellings no visible entry carries.
    const hiddenOnly = ['cokolaba', 'cokolaca', 'cokolaga', 'cokolana', 'cokolasa', 'cokolava'];
    const dictionary = ['cokolada', 'cokoladas', 'cokoladz', 'cokolady', 'cokolata', ...hiddenOnly];
    const visible = new Map([
      ['cokolada', 1000],
      ['cokoladas', 500],
      ['cokoladz', 400],
      ['cokolady', 300],
      ['cokolata', 2],
    ]);
    const forms = new Map<string, readonly number[]>([
      ['cokolada', [42]],
      ['cokolady', [42]],
    ]);
    const { counted, discovered, source } = makeStaffSource(scopeId, dictionary, visible);
    const expansion = yield* expandTypoTokens({
      exceptions: new Set(['cokoladz']),
      lexicon: { identity, lookup: lexemesOf(forms) },
      policy: { ...policy, morphology: { identity, kind: 'enabled' } },
      scopeId,
      source,
      tokens: tokensOf('cokolada'),
    });
    expect(discovered).toHaveLength(1);
    // The exact term, the prefix extension, the protected target and the inflection never reach the count.
    expect(counted).toEqual([[...hiddenOnly, 'cokolata'].toSorted()]);
    // Hidden-only candidates have no visible frequency and never displace the visible misspelling.
    expect(expansion).toEqual([
      { terms: [{ distance: 1, documentFrequency: 2, term: 'cokolata' }], token: 'cokolada' },
    ]);
  }),
);

it.effect('counts nothing when no discovered staff term survives verification', () =>
  Effect.gen(function* nothingCounted() {
    const { counted, discovered, source } = makeStaffSource(
      scopeId,
      ['cokolada', 'cokoladas'],
      new Map([
        ['cokolada', 1000],
        ['cokoladas', 500],
      ]),
    );
    const expansion = yield* expandTypoTokens({
      exceptions: none,
      policy,
      scopeId,
      source,
      tokens: tokensOf('cokolada'),
    });
    expect([discovered.length, counted]).toEqual([1, []]);
    expect(expansion).toEqual([{ terms: [], token: 'cokolada' }]);
  }),
);

it('counts page frequencies for maintenance', () => {
  expect([...countTypoTerms([['mleko', 'kakao'], ['mleko', 'mleko'], []])]).toEqual([
    ['mleko', 2],
    ['kakao', 1],
  ]);
});
