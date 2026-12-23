import { describe, expect, it } from 'effect-rstest';

import { structuredScopePrefix } from '../../src/search/structured/model.ts';
import type {
  LexemePosition,
  LexemeVector,
  TsQueryLexemeNode,
  TsQueryNode,
  WeightClass,
  WeightRestriction,
} from '../../src/search/structured/model.ts';
import {
  countTsQueryOperands,
  evaluateTsQuery,
  measureTsQuery,
  renderTsQuery,
  renderTsVector,
  simplifyTsQuery,
  TSQUERY_MAX_STORAGE_BYTES,
  withoutTsQueryPrefixes,
} from '../../src/search/structured/tsquery.ts';

const at = (position: number, weight: WeightClass = 'D'): LexemePosition => ({ position, weight });
const vectorOf = (entries: Readonly<Record<string, readonly LexemePosition[]>>): LexemeVector =>
  new Map(Object.entries(entries));
const lexeme = (text: string, options: { prefix?: boolean; weights?: WeightRestriction } = {}): TsQueryLexemeNode => {
  const prefix = options.prefix ?? false;
  return options.weights === undefined
    ? { kind: 'lexeme', prefix, text }
    : { kind: 'lexeme', prefix, text, weights: options.weights };
};
const and = (...items: readonly TsQueryNode[]): TsQueryNode => ({ items, kind: 'and' });
const or = (...items: readonly TsQueryNode[]): TsQueryNode => ({ items, kind: 'or' });
const phrase = (...items: readonly TsQueryNode[]): TsQueryNode => ({ items, kind: 'phrase' });
const TRUE: TsQueryNode = { kind: 'true' };
const FALSE: TsQueryNode = { kind: 'false' };

/*
 * Product "Triko červené" (title, class A), brand "O'Neil" (class B), description "bavlněné
 * triko s krátkým rukávem" (class D). Each value starts two positions after the previous one.
 * Member lexemes (`u:`, `n:`) and the facet marker are positionless, as in the full vector.
 */
const product = vectorOf({
  'f:1z': [],
  'm:2s': [at(1, 'A'), at(7)],
  'n:9': [],
  't:bavlnene': [at(6)],
  't:cervene': [at(2, 'A')],
  't:kratkym': [at(9)],
  "t:o'neil": [at(4, 'B')],
  't:rukavem': [at(10)],
  't:s': [at(8)],
  't:triko': [at(1, 'A'), at(7)],
  'u:xl': [],
});

describe('renderTsVector', () => {
  it('renders positions with weight classes and omits the default class D', () => {
    expect(renderTsVector(vectorOf({ 't:cervene': [at(2, 'A')], 't:triko': [at(1, 'A'), at(7), at(12, 'C')] }))).toBe(
      "'t:cervene':2A 't:triko':1A,7,12C",
    );
  });

  it('renders a positionless lexeme bare and the empty vector as empty text', () => {
    expect(renderTsVector(vectorOf({ 'f:1z': [], 'u:xl': [] }))).toBe("'f:1z' 'u:xl'");
    expect(renderTsVector(new Map())).toBe('');
  });

  it('doubles quotes and backslashes and keeps spaces, colons and operators inside the quotes', () => {
    expect(renderTsVector(vectorOf({ 't:a\\b': [], "t:o'neil": [at(1, 'B')], 't:x & !y:*': [at(3)] }))).toBe(
      String.raw`'t:a\\b' 't:o''neil':1B 't:x & !y:*':3`,
    );
  });

  it('puts the scope prefix in front of every lexeme', () => {
    const prefix = structuredScopePrefix('46655');
    expect(prefix).toBe('zzz|');
    expect(renderTsVector(vectorOf({ 'f:1z': [], 't:triko': [at(1, 'A')] }), prefix)).toBe(
      "'zzz|f:1z' 'zzz|t:triko':1A",
    );
  });
});

describe('renderTsQuery', () => {
  it('renders exact, prefix and weight-restricted lexemes', () => {
    expect(renderTsQuery(lexeme('t:triko'))).toBe("'t:triko'");
    expect(renderTsQuery(lexeme('t:tri', { prefix: true }))).toBe("'t:tri':*");
    expect(renderTsQuery(lexeme('t:triko', { weights: 'AB' }))).toBe("'t:triko':AB");
    expect(renderTsQuery(lexeme('t:tri', { prefix: true, weights: 'ABC' }))).toBe("'t:tri':*ABC");
  });

  it('escapes the lexeme and applies the scope prefix to every operand', () => {
    expect(renderTsQuery(lexeme("t:o'neil"))).toBe("'t:o''neil'");
    expect(renderTsQuery(lexeme(String.raw`t:a\b`, { prefix: true }))).toBe(String.raw`'t:a\\b':*`);
    expect(renderTsQuery(and(lexeme('t:triko'), or(lexeme('f:a'), lexeme('f:b'))), 'zzz|')).toBe(
      "'zzz|t:triko' & ( 'zzz|f:a' | 'zzz|f:b' )",
    );
  });

  it('parenthesizes only where PostgreSQL precedence needs it', () => {
    expect(renderTsQuery(or(and(lexeme('a'), lexeme('b')), lexeme('c')))).toBe("'a' & 'b' | 'c'");
    expect(renderTsQuery(and(or(lexeme('a'), lexeme('b')), lexeme('c')))).toBe("( 'a' | 'b' ) & 'c'");
    expect(renderTsQuery(and(phrase(lexeme('a'), lexeme('b')), lexeme('c')))).toBe("'a' <-> 'b' & 'c'");
    expect(renderTsQuery(or(phrase(lexeme('a'), lexeme('b')), lexeme('c')))).toBe("'a' <-> 'b' | 'c'");
  });

  it('renders a phrase of lexemes and alternatives with distance one', () => {
    expect(
      renderTsQuery(
        phrase(
          or(lexeme('t:triko'), lexeme('m:2s')),
          lexeme('t:cervene', { weights: 'A' }),
          lexeme('t:x', { prefix: true }),
        ),
      ),
    ).toBe("( 't:triko' | 'm:2s' ) <-> 't:cervene':A <-> 't:x':*");
  });

  it('flattens nested operators and removes constants below the root', () => {
    expect(renderTsQuery(and(lexeme('a'), and(lexeme('b'), TRUE), lexeme('c')))).toBe("'a' & 'b' & 'c'");
    expect(renderTsQuery(or(lexeme('a'), or(FALSE, lexeme('b'))))).toBe("'a' | 'b'");
    expect(renderTsQuery(and(lexeme('a'), or(lexeme('b'), FALSE)))).toBe("'a' & 'b'");
    expect(renderTsQuery(phrase(lexeme('a'), phrase(lexeme('b'), lexeme('c'))))).toBe("'a' <-> 'b' <-> 'c'");
    expect(renderTsQuery(phrase(lexeme('a')))).toBe("'a'");
  });

  it('renders the constants as a tautology and a contradiction, because tsquery has none', () => {
    expect(renderTsQuery(TRUE)).toBe("'!' | !'!'");
    expect(renderTsQuery(FALSE, 'zzz|')).toBe("'zzz|!' & !'zzz|!'");
    expect(renderTsQuery(or(lexeme('a'), TRUE))).toBe("'!' | !'!'");
    expect(renderTsQuery(and(lexeme('a'), or()))).toBe("'!' & !'!'");
  });
});

describe('simplifyTsQuery', () => {
  it('folds constants to the root and reports the empty operators', () => {
    expect(simplifyTsQuery(and())).toStrictEqual(TRUE);
    expect(simplifyTsQuery(phrase())).toStrictEqual(TRUE);
    expect(simplifyTsQuery(or())).toStrictEqual(FALSE);
    expect(simplifyTsQuery(and(lexeme('a'), or(FALSE, FALSE)))).toStrictEqual(FALSE);
    expect(simplifyTsQuery(or(and(TRUE, TRUE), lexeme('a')))).toStrictEqual(TRUE);
    expect(simplifyTsQuery(and(TRUE, lexeme('a')))).toStrictEqual(lexeme('a'));
  });

  it('makes a phrase unsatisfiable when an operand is not a lexeme or alternatives of lexemes', () => {
    expect(simplifyTsQuery(phrase(lexeme('a'), FALSE))).toStrictEqual(FALSE);
    expect(simplifyTsQuery(phrase(lexeme('a'), or()))).toStrictEqual(FALSE);
    expect(simplifyTsQuery(phrase(lexeme('a'), TRUE))).toStrictEqual(FALSE);
    expect(simplifyTsQuery(phrase(lexeme('a'), and(lexeme('b'), lexeme('c'))))).toStrictEqual(FALSE);
    expect(simplifyTsQuery(phrase(lexeme('a'), or(lexeme('b'), FALSE)))).toStrictEqual(
      phrase(lexeme('a'), lexeme('b')),
    );
  });

  it('classifies a phrase operand by what it simplifies to', () => {
    expect(simplifyTsQuery(phrase(lexeme('a'), and(lexeme('b'))))).toStrictEqual(phrase(lexeme('a'), lexeme('b')));
    expect(simplifyTsQuery(phrase(lexeme('a'), or(lexeme('b'), and(lexeme('c')))))).toStrictEqual(
      phrase(lexeme('a'), or(lexeme('b'), lexeme('c'))),
    );
    expect(simplifyTsQuery(phrase(lexeme('a'), and(TRUE, phrase(lexeme('b'), lexeme('c')))))).toStrictEqual(
      phrase(lexeme('a'), lexeme('b'), lexeme('c')),
    );
    expect(renderTsQuery(phrase(lexeme('a'), or(lexeme('b'), and(lexeme('c')))))).toBe("'a' <-> ( 'b' | 'c' )");
    expect(evaluateTsQuery(phrase(lexeme('t:triko'), and(lexeme('t:cervene'))), product)).toBe(true);
    expect(simplifyTsQuery(phrase(lexeme('a'), or(lexeme('b'), and(lexeme('c'), lexeme('d')))))).toStrictEqual(FALSE);
  });

  it('treats every operand that reduces to true alike, simplified beforehand or not', () => {
    const inner = phrase();
    expect(simplifyTsQuery(phrase(lexeme('a'), inner))).toStrictEqual(FALSE);
    expect(simplifyTsQuery(phrase(lexeme('a'), simplifyTsQuery(inner)))).toStrictEqual(FALSE);
    expect(simplifyTsQuery(phrase(lexeme('a'), and()))).toStrictEqual(FALSE);
    expect(simplifyTsQuery(phrase(inner))).toStrictEqual(FALSE);
    expect(evaluateTsQuery(phrase(lexeme('t:triko'), inner), product)).toBe(false);
    // Simplifying a subtree first never changes the result.
    const subtrees = [
      phrase(lexeme('b'), lexeme('c')),
      phrase(lexeme('b')),
      or(lexeme('b'), and(lexeme('c'))),
      or(lexeme('b'), phrase(lexeme('c'), lexeme('d'))),
      and(lexeme('b'), lexeme('c')),
      or(),
    ];
    expect(subtrees.map((subtree) => simplifyTsQuery(phrase(lexeme('a'), simplifyTsQuery(subtree))))).toStrictEqual(
      subtrees.map((subtree) => simplifyTsQuery(phrase(lexeme('a'), subtree))),
    );
  });
});

/** Slot graph of §2: both alternatives of a slot continue with the same remaining suffix object. */
const sharedSuffixQuery = (slots: number): TsQueryNode => {
  let suffix: TsQueryNode = lexeme('t:end');
  for (let slot = 0; slot < slots; slot += 1) {
    suffix = or(and(lexeme(`t:a${slot}`), suffix), and(lexeme(`t:b${slot}`), suffix));
  }
  return suffix;
};
const operandTexts = (rendered: string): number => rendered.split("'t:").length - 1;

describe('withoutTsQueryPrefixes', () => {
  it('keeps the whole-word operands and makes a prefix-only operand false', () => {
    const tri = lexeme('t:tri', { prefix: true });
    expect(withoutTsQueryPrefixes(or(lexeme('t:triko'), tri))).toEqual(lexeme('t:triko'));
    expect(withoutTsQueryPrefixes(tri)).toEqual(FALSE);
    expect(withoutTsQueryPrefixes(phrase(tri, lexeme('t:cervene')))).toEqual(FALSE);
    expect(withoutTsQueryPrefixes(and(or(lexeme('t:triko'), tri), lexeme('t:cervene')))).toEqual(
      and(lexeme('t:triko'), lexeme('t:cervene')),
    );
  });

  it('drops an exclusion of a prefix item and keeps the excluded prefix lexemes of the others', () => {
    const excluded: TsQueryNode = {
      excluded: [lexeme('t:tri', { prefix: true })],
      item: lexeme('m:2s'),
      kind: 'except',
    };
    expect(withoutTsQueryPrefixes(excluded)).toEqual(excluded);
    expect(
      withoutTsQueryPrefixes({ excluded: [lexeme('t:triko')], item: lexeme('m:2', { prefix: true }), kind: 'except' }),
    ).toEqual(FALSE);
  });

  it('holds where the query holds through a whole word only', () => {
    const query = phrase(or(lexeme('t:triko'), lexeme('t:tri', { prefix: true })), lexeme('t:cervene'));
    expect(evaluateTsQuery(withoutTsQueryPrefixes(query), product)).toBe(true);
    const prefixOnly = phrase(lexeme('t:tri', { prefix: true }), lexeme('t:cervene'));
    expect(evaluateTsQuery(prefixOnly, product)).toBe(true);
    expect(evaluateTsQuery(withoutTsQueryPrefixes(prefixOnly), product)).toBe(false);
  });
});

describe('measureTsQuery', () => {
  it('counts the lexeme operands of the rendered query', () => {
    expect(countTsQueryOperands(and(lexeme('a'), or(lexeme('b'), lexeme('c')), TRUE))).toBe(3);
    expect(countTsQueryOperands(phrase(or(lexeme('a'), lexeme('b')), lexeme('c')))).toBe(3);
    expect(countTsQueryOperands(FALSE)).toBe(2);
    expect(countTsQueryOperands(and(lexeme('a'), phrase(lexeme('b'), TRUE)))).toBe(2);
    expect(countTsQueryOperands(or(lexeme('a'), phrase(lexeme('b'), and(lexeme('c'), lexeme('d')))))).toBe(1);
    expect(countTsQueryOperands(and(lexeme('a'), and(lexeme('b')), or(FALSE, lexeme('a'))))).toBe(3);
  });

  it('counts operand bytes as UTF-8 stores them', () => {
    const texts = ['t:triko', 't:čepice', 't:👕', 't:\uD800x'];
    const bytes = texts.reduce((total, text) => total + new TextEncoder().encode(text).length + 1, 0);
    expect(measureTsQuery(and(...texts.map((text) => lexeme(text)))).storageBytes).toBe(bytes);
  });

  it('agrees with the rendered text on a graph with shared suffixes', () => {
    // Each slot doubles the suffix and adds two operands: 1, 4, 10, 22, 46, 94.
    const query = sharedSuffixQuery(5);
    expect(countTsQueryOperands(query)).toBe(94);
    expect(operandTexts(renderTsQuery(query))).toBe(94);
    expect(operandTexts(renderTsQuery(query, 'zzz|'))).toBe(0);
    // 31 * 't:end' (5 bytes) + per slot 2^(4 - slot) * 2 operands of 4 bytes, plus one terminator each.
    expect(measureTsQuery(query).storageBytes).toBe(31 * 5 + 62 * 4 + 94 + 1 * 5);
    expect(measureTsQuery(query, 'zzz|').storageBytes).toBe(measureTsQuery(query).storageBytes + 94 * 4);
  });

  it('reports a 32-slot graph with shared suffixes as over the cap without expanding it', () => {
    // Expanded, this query has more than eight billion operands.
    const query = sharedSuffixQuery(32);
    expect(countTsQueryOperands(query)).toBe(4001);
    expect(measureTsQuery(query).operands).toBe(TSQUERY_MAX_STORAGE_BYTES + 1);
    expect(measureTsQuery(query).storageBytes).toBe(TSQUERY_MAX_STORAGE_BYTES + 1);
    // 11 slots still fit nothing: 3 * 2^11 - 2 operands.
    expect(countTsQueryOperands(sharedSuffixQuery(11))).toBe(4001);
    expect(countTsQueryOperands(sharedSuffixQuery(10))).toBe(3070);
  });

  it('counts the stored bytes of every occurrence: UTF-8 text, scope prefix and terminator', () => {
    expect(measureTsQuery(lexeme('t:triko'))).toStrictEqual({ operands: 1, storageBytes: 8 });
    expect(measureTsQuery(lexeme('t:žluťoučký', { prefix: true, weights: 'A' }))).toStrictEqual({
      operands: 1,
      storageBytes: 16,
    });
    expect(measureTsQuery(lexeme("t:o'neil"), 'zzz|')).toStrictEqual({ operands: 1, storageBytes: 13 });
    const repeated = lexeme('t:€€');
    expect(measureTsQuery(and(repeated, or(repeated, repeated)), 'zzz|')).toStrictEqual({
      operands: 3,
      storageBytes: 3 * (4 + 2 + 6 + 1),
    });
    // The constants render two operands over the constant lexeme.
    expect(measureTsQuery(TRUE)).toStrictEqual({ operands: 2, storageBytes: 4 });
    expect(measureTsQuery(and(lexeme('a'), FALSE), 'zzz|')).toStrictEqual({ operands: 2, storageBytes: 12 });
  });

  it('finds the storage limit under the operand cap with multibyte lexemes', () => {
    // 128 three-byte characters: 386 bytes of text, 387 stored. 2,709 of them leave 193 bytes.
    const wide = lexeme(`t:${'€'.repeat(128)}`);
    const wides = Array.from({ length: 2709 }, () => wide);
    const exact = and(...wides, lexeme(`t:${'€'.repeat(63)}a`));
    const over = and(...wides, lexeme(`t:${'€'.repeat(63)}ab`));
    expect(measureTsQuery(exact)).toStrictEqual({ operands: 2710, storageBytes: TSQUERY_MAX_STORAGE_BYTES });
    expect(measureTsQuery(over)).toStrictEqual({ operands: 2710, storageBytes: TSQUERY_MAX_STORAGE_BYTES + 1 });
    // The scope prefix is stored with every operand.
    expect(measureTsQuery(exact, 'z|').storageBytes).toBe(TSQUERY_MAX_STORAGE_BYTES + 1);
    // 3,000 such operands pass the operand cap and still cannot be cast.
    const many = or(...Array.from({ length: 3000 }, () => wide));
    expect(countTsQueryOperands(many)).toBe(3000);
    expect(measureTsQuery(many).storageBytes).toBeGreaterThan(TSQUERY_MAX_STORAGE_BYTES);
  });
});

describe('evaluateTsQuery', () => {
  it('matches exact lexemes only, and prefix lexemes by their start', () => {
    expect(evaluateTsQuery(lexeme('t:triko'), product)).toBe(true);
    expect(evaluateTsQuery(lexeme('t:trik'), product)).toBe(false);
    expect(evaluateTsQuery(lexeme('t:trik', { prefix: true }), product)).toBe(true);
    expect(evaluateTsQuery(lexeme('t:triko', { prefix: true }), product)).toBe(true);
    expect(evaluateTsQuery(lexeme('t:trikot', { prefix: true }), product)).toBe(false);
    // A prefix never crosses the namespace: the member surface `u:xl` is not a `t:` lexeme.
    expect(evaluateTsQuery(lexeme('t:x', { prefix: true }), product)).toBe(false);
    expect(evaluateTsQuery(lexeme('u:x', { prefix: true }), product)).toBe(true);
  });

  it('restricts a lexeme to weight classes', () => {
    expect(evaluateTsQuery(lexeme('t:triko', { weights: 'A' }), product)).toBe(true);
    expect(evaluateTsQuery(lexeme("t:o'neil", { weights: 'A' }), product)).toBe(false);
    expect(evaluateTsQuery(lexeme("t:o'neil", { weights: 'AB' }), product)).toBe(true);
    expect(evaluateTsQuery(lexeme('t:bavlnene', { weights: 'ABC' }), product)).toBe(false);
    expect(evaluateTsQuery(lexeme('t:bavlnene'), product)).toBe(true);
    // Prefix with a restriction: some matching lexeme must carry an allowed class.
    expect(evaluateTsQuery(lexeme('t:b', { prefix: true, weights: 'ABC' }), product)).toBe(false);
    expect(evaluateTsQuery(lexeme('t:', { prefix: true, weights: 'AB' }), product)).toBe(true);
  });

  it('lets a positionless lexeme satisfy a weight restriction, as PostgreSQL does', () => {
    expect(evaluateTsQuery(lexeme('u:xl', { weights: 'A' }), product)).toBe(true);
    expect(evaluateTsQuery(lexeme('f:', { prefix: true, weights: 'A' }), product)).toBe(true);
  });

  it('combines with and / or', () => {
    expect(evaluateTsQuery(and(lexeme('t:triko'), lexeme('t:cervene')), product)).toBe(true);
    expect(evaluateTsQuery(and(lexeme('t:triko'), lexeme('t:modre')), product)).toBe(false);
    expect(evaluateTsQuery(or(lexeme('t:modre'), lexeme('t:cervene')), product)).toBe(true);
    expect(evaluateTsQuery(or(lexeme('t:modre'), lexeme('t:zelene')), product)).toBe(false);
    expect(evaluateTsQuery(and(lexeme('t:triko'), or(lexeme('f:1z'), lexeme('f:20'))), product)).toBe(true);
    expect(evaluateTsQuery(and(lexeme('t:triko'), or(lexeme('f:1y'), lexeme('f:20'))), product)).toBe(false);
  });

  it('requires adjacent positions in a phrase', () => {
    expect(evaluateTsQuery(phrase(lexeme('t:triko'), lexeme('t:cervene')), product)).toBe(true);
    expect(evaluateTsQuery(phrase(lexeme('t:cervene'), lexeme('t:triko')), product)).toBe(false);
    expect(
      evaluateTsQuery(phrase(lexeme('t:triko'), lexeme('t:s'), lexeme('t:kratkym'), lexeme('t:rukavem')), product),
    ).toBe(true);
    expect(evaluateTsQuery(phrase(lexeme('t:triko'), lexeme('t:kratkym')), product)).toBe(false);
  });

  it('never matches a phrase across two field values, which are two positions apart', () => {
    // "červené" ends the title at 2, "o'neil" is the brand at 4, "bavlněné" starts the description at 6.
    expect(evaluateTsQuery(phrase(lexeme('t:cervene'), lexeme("t:o'neil")), product)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme("t:o'neil"), lexeme('t:bavlnene')), product)).toBe(false);
    expect(evaluateTsQuery(and(lexeme('t:cervene'), lexeme("t:o'neil")), product)).toBe(true);
  });

  it('takes alternatives, prefixes and morphology lexemes at the position of the surface token', () => {
    expect(evaluateTsQuery(phrase(or(lexeme('t:tricko'), lexeme('m:2s')), lexeme('t:cervene')), product)).toBe(true);
    expect(evaluateTsQuery(phrase(lexeme('m:2s'), lexeme('t:cerv', { prefix: true })), product)).toBe(true);
    expect(evaluateTsQuery(phrase(or(lexeme('t:tricko'), lexeme('m:77')), lexeme('t:cervene')), product)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme('t:b', { prefix: true }), lexeme('t:t', { prefix: true })), product)).toBe(
      true,
    );
  });

  it('uses only positions of an allowed weight class inside a phrase', () => {
    // "triko" is class A at 1 and class D at 7; only the description occurrence precedes "s".
    expect(evaluateTsQuery(phrase(lexeme('t:triko', { weights: 'A' }), lexeme('t:s')), product)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme('t:triko'), lexeme('t:s')), product)).toBe(true);
    expect(evaluateTsQuery(phrase(lexeme('t:triko', { weights: 'A' }), lexeme('t:cervene')), product)).toBe(true);
  });

  it('never matches a phrase when an operand has no positions', () => {
    // PostgreSQL cannot decide adjacency without positions; `@@` then answers false.
    expect(evaluateTsQuery(phrase(lexeme('t:cervene'), lexeme('u:xl')), product)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme('u:xl'), lexeme('t:cervene'), lexeme('t:rukavem')), product)).toBe(false);
    expect(evaluateTsQuery(phrase(or(lexeme('t:zzz'), lexeme('n:9')), lexeme('t:triko')), product)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme('u:xl'), lexeme('t:modre')), product)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme('t:cervene'), lexeme('t:triko'), lexeme('u:xl')), product)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme('t:triko'), lexeme('t:cervene'), lexeme('u:xl')), product)).toBe(false);
    // "triko" at 7 is adjacent to "s" at 8, but the other alternative has no positions.
    expect(evaluateTsQuery(phrase(or(lexeme('t:triko'), lexeme('f:1z')), lexeme('t:s')), product)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme('t:triko'), lexeme('t:s')), product)).toBe(true);
    // A prefix operand that matches any positionless lexeme is undecidable as well.
    const stripped = vectorOf({ 't:cervene': [at(2)], 't:tri': [], 't:triko': [at(1)] });
    expect(evaluateTsQuery(phrase(lexeme('t:tri', { prefix: true }), lexeme('t:cervene')), stripped)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme('t:trik', { prefix: true }), lexeme('t:cervene')), stripped)).toBe(true);
    // Outside a phrase the positionless lexeme still matches.
    expect(evaluateTsQuery(and(lexeme('t:cervene'), lexeme('u:xl')), product)).toBe(true);
    expect(evaluateTsQuery(lexeme('t:tri', { prefix: true }), stripped)).toBe(true);
  });

  it('evaluates the constants and the empty vector', () => {
    const empty: LexemeVector = new Map();
    expect(evaluateTsQuery(TRUE, product)).toBe(true);
    expect(evaluateTsQuery(FALSE, product)).toBe(false);
    expect(evaluateTsQuery(TRUE, empty)).toBe(true);
    expect(evaluateTsQuery(lexeme('t:', { prefix: true }), empty)).toBe(false);
    expect(evaluateTsQuery(and(lexeme('t:triko'), TRUE), product)).toBe(true);
    expect(evaluateTsQuery(or(lexeme('t:modre'), FALSE), product)).toBe(false);
    expect(evaluateTsQuery(phrase(lexeme('t:triko'), FALSE), product)).toBe(false);
  });

  it('gives the same answer for the simplified and the original query', () => {
    const queries = [
      and(lexeme('t:triko'), or(FALSE, phrase(lexeme('t:triko'), phrase(lexeme('t:cervene'))))),
      or(and(), lexeme('t:modre')),
      phrase(or(lexeme('t:modre'), or(lexeme('m:2s'), FALSE)), lexeme('t:s')),
    ];
    expect(queries.map((query) => evaluateTsQuery(query, product))).toStrictEqual([true, true, true]);
    expect(queries.map((query) => evaluateTsQuery(simplifyTsQuery(query), product))).toStrictEqual([true, true, true]);
  });
});

describe('same-position exclusions', () => {
  const exclusion = {
    excluded: [lexeme("t:ž'", { prefix: true }), lexeme(String.raw`x:a\b`, { weights: 'A' })],
    item: lexeme('m:2s', { weights: 'AB' }),
    kind: 'except',
  } as const;

  it('preserves exclusions during simplification and measures and renders every scoped operand', () => {
    expect(simplifyTsQuery(exclusion)).toBe(exclusion);
    expect(measureTsQuery(exclusion, 'z|')).toStrictEqual({ operands: 3, storageBytes: 23 });
    expect(renderTsQuery(exclusion, 'z|')).toBe(String.raw`( 'z|m:2s':AB <0> !( 'z|t:ž''':* | 'z|x:a\\b' ) )`);
  });

  it('subtracts matching positions at any weight, including when used as a phrase alternative', () => {
    const vector = vectorOf({
      'm:2s': [at(1, 'A'), at(3, 'B'), at(5)],
      [String.raw`x:a\b`]: [at(3, 'C')],
      't:next': [at(4)],
      "t:ž'ebra": [at(1)],
    });
    const next = lexeme('t:next');
    const prefixOnly = { ...exclusion, excluded: [exclusion.excluded[0]] } as const;
    const query = phrase(or(lexeme('t:missing'), prefixOnly), next);
    expect(evaluateTsQuery(exclusion, vector)).toBe(false);
    expect(evaluateTsQuery(query, vector)).toBe(true);
    expect(measureTsQuery(query).operands).toBe(4);
    expect(evaluateTsQuery(phrase(prefixOnly, lexeme('t:next', { weights: 'A' })), vector)).toBe(false);
  });

  it('keeps other phrase alternatives when the exclusion item has no matching position', () => {
    const query = phrase(
      or(lexeme('t:x'), { excluded: [lexeme('t:b')], item: lexeme('m:a', { weights: 'A' }), kind: 'except' }),
      lexeme('t:y'),
    );
    const entries = { 't:b': [], 't:x': [at(1)], 't:y': [at(2)] };
    expect(evaluateTsQuery(query, vectorOf(entries))).toBe(true);
    expect(evaluateTsQuery(query, vectorOf({ ...entries, 'm:a': [at(1)] }))).toBe(true);
  });

  it('does not match when either side matches a positionless entry', () => {
    expect(evaluateTsQuery(exclusion, vectorOf({ 'm:2s': [] }))).toBe(false);
    expect(evaluateTsQuery(exclusion, vectorOf({ 'm:2s': [at(1, 'A')], "t:ž'ebra": [] }))).toBe(false);
  });
});

const doubled = (junction: typeof or, leaf: TsQueryNode, levels: number): TsQueryNode => {
  let node = leaf;
  for (let depth = 0; depth < levels; depth += 1) {
    node = junction(node, node);
  }
  return node;
};

describe('absorbing constants in shared graphs', () => {
  it('never expands an earlier shared subtree when a later item absorbs the junction', () => {
    const vector: LexemeVector = new Map();
    const leaf = lexeme('t:shared');
    const sharedOr = doubled(or, leaf, 20);
    const tautology = or(sharedOr, TRUE);
    const contradiction = and(doubled(and, leaf, 20), FALSE);
    expect(measureTsQuery(tautology)).toStrictEqual({ operands: 2, storageBytes: 4 });
    expect(measureTsQuery(contradiction)).toStrictEqual({ operands: 2, storageBytes: 4 });
    expect(renderTsQuery(tautology)).toBe("'!' | !'!'");
    expect(renderTsQuery(contradiction)).toBe("'!' & !'!'");
    expect(evaluateTsQuery(tautology, vector)).toBe(true);
    expect(evaluateTsQuery(contradiction, vector)).toBe(false);

    for (const invalidSlot of [or(), TRUE, and(leaf, leaf)]) {
      const query = phrase(sharedOr, invalidSlot);
      expect(measureTsQuery(query)).toStrictEqual({ operands: 2, storageBytes: 4 });
      expect(renderTsQuery(query)).toBe(renderTsQuery(FALSE));
      expect(evaluateTsQuery(query, vector)).toBe(false);
    }
  });

  it('renders and evaluates a shared OR tree at the storage limit', () => {
    const query = doubled(or, lexeme('t:a'), 18);
    const operands = 2 ** 18;
    expect(measureTsQuery(query)).toStrictEqual({ operands, storageBytes: TSQUERY_MAX_STORAGE_BYTES });
    expect(renderTsQuery(query)).toBe(`${"'t:a' | ".repeat(operands - 1)}'t:a'`);
    expect(evaluateTsQuery(query, vectorOf({ 't:a': [at(1)] }))).toBe(true);
  });
});
