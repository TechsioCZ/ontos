import type { PgClient } from '@effect/sql-pg';
import { NodeCrypto } from '@effect/platform-node';
import { Cause, Effect, Exit, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { compareCoreSearchText } from '../../src/search/structured/contracts.ts';
import { STRUCTURED_WEIGHT_RESTRICTIONS } from '../../src/search/structured/model.ts';
import type {
  LexemePosition,
  LexemeVector,
  TsQueryLexemeNode,
  TsQueryNode,
  WeightClass,
  WeightRestriction,
} from '../../src/search/structured/model.ts';
import {
  evaluateTsQuery,
  measureTsQuery,
  renderTsQuery,
  renderTsVector,
  TSQUERY_MAX_STORAGE_BYTES,
} from '../../src/search/structured/tsquery.ts';
import { testDatabaseClients } from '../support/database.ts';

interface TsQueryCase {
  readonly prefix: string;
  readonly query: TsQueryNode;
  readonly vector: LexemeVector;
}

const queryEffect = <Row extends object>(
  client: PgClient.PgClient,
  statement: string,
  parameters: readonly unknown[] = [],
) => client.unsafe<Row>(statement, parameters);

const at = (position: number, weight: WeightClass = 'D'): LexemePosition => ({ position, weight });
const vectorOf = (entries: Readonly<Record<string, readonly LexemePosition[]>>): LexemeVector =>
  new Map(Object.entries(entries).toSorted(([left], [right]) => compareCoreSearchText(left, right)));
const lexeme = (text: string, prefix = false, weights?: WeightRestriction): TsQueryLexemeNode =>
  weights === undefined ? { kind: 'lexeme', prefix, text } : { kind: 'lexeme', prefix, text, weights };
const except = (item: TsQueryLexemeNode, ...excluded: [TsQueryLexemeNode, ...TsQueryLexemeNode[]]): TsQueryNode => ({
  excluded,
  item,
  kind: 'except',
});
const and = (...items: readonly TsQueryNode[]): TsQueryNode => ({ items, kind: 'and' });
const or = (...items: readonly TsQueryNode[]): TsQueryNode => ({ items, kind: 'or' });
const phrase = (...items: readonly TsQueryNode[]): TsQueryNode => ({ items, kind: 'phrase' });
const TRUE: TsQueryNode = { kind: 'true' };
const FALSE: TsQueryNode = { kind: 'false' };

/** Lexemes in the engine's namespaces, including every character the renderer must quote. */
const VECTOR_LEXEMES = [
  't:triko',
  't:trikot',
  't:tri',
  't:cervene',
  't:s',
  'm:2s',
  'm:2t',
  'u:xl',
  'n:9',
  'f:1z',
  "t:o'neil",
  String.raw`t:a\b`,
  't:two words',
  't:a&b|!c',
  't:(x):*',
  't:žluťoučký',
] as const;
/** Query texts: the lexemes above, starts of them, and texts no vector carries. */
const QUERY_TEXTS = [
  ...VECTOR_LEXEMES,
  't:',
  't:tr',
  'm:',
  'm:2',
  'u:',
  'f:',
  "t:o'",
  't:a\\',
  't:a&',
  't:žlu',
  't:two ',
  't:zzz',
  'm:zz',
] as const;
const WEIGHT_CLASSES = ['A', 'B', 'C', 'D'] as const;
const SCOPE_PREFIX = 'zzz|';
const OTHER_SCOPE_PREFIX = 'zzy|';
const MAX_POSITION = 9;
const GENERATED_CASES = 4000;
const BATCH_SIZE = 500;
const LCG_MULTIPLIER = 48_271;
const LCG_MODULUS = 2_147_483_647;

/** Deterministic stream (Lehmer generator); the same cases on every run. */
const makeRandom = (seed: number) => {
  let state = seed;
  const next = (): number => {
    state = (state * LCG_MULTIPLIER) % LCG_MODULUS;
    return state / LCG_MODULUS;
  };
  return {
    below: (limit: number): number => Math.floor(next() * limit),
    chance: (probability: number): boolean => next() < probability,
    pick: <Item>(items: readonly [Item, ...Item[]]): Item => items[Math.floor(next() * items.length)] ?? items[0],
  };
};
type Random = ReturnType<typeof makeRandom>;

const generatePositions = (random: Random, positional: boolean): readonly LexemePosition[] => {
  if (!positional && random.chance(0.3)) {
    return [];
  }
  const positions = new Map<number, WeightClass>();
  const wanted = 1 + random.below(3);
  for (let index = 0; index < wanted; index += 1) {
    positions.set(1 + random.below(MAX_POSITION), random.pick(WEIGHT_CLASSES));
  }
  return Array.from(positions, ([position, weight]) => at(position, weight)).toSorted(
    (left, right) => left.position - right.position,
  );
};

const generateVector = (random: Random): LexemeVector => {
  const entries: Record<string, readonly LexemePosition[]> = {};
  for (const text of VECTOR_LEXEMES) {
    if (random.chance(0.45)) {
      entries[text] = generatePositions(random, text.startsWith('m:') || text.startsWith('t:'));
    }
  }
  return vectorOf(entries);
};

const generateLexeme = (random: Random): TsQueryNode =>
  lexeme(
    random.pick(QUERY_TEXTS),
    random.chance(0.4),
    random.chance(0.3) ? random.pick(STRUCTURED_WEIGHT_RESTRICTIONS) : undefined,
  );

const generateExcept = (random: Random): TsQueryNode =>
  except(
    lexeme(random.pick(['m:2s', 'm:2t', 'm:2']), random.chance(0.4), random.pick(STRUCTURED_WEIGHT_RESTRICTIONS)),
    lexeme(random.pick(['t:triko', 't:tri', 't:cervene']), random.chance(0.4)),
    lexeme(random.pick(['t:s', 't:trikot'])),
  );

const generatePhraseAlternative = (random: Random): TsQueryNode =>
  random.chance(0.35) ? generateExcept(random) : generateLexeme(random);

const generateItems = (random: Random, generate: () => TsQueryNode): readonly TsQueryNode[] =>
  Array.from({ length: 2 + random.below(2) }, generate);

const generatePhrase = (random: Random): TsQueryNode =>
  phrase(
    ...generateItems(random, () =>
      random.chance(0.3)
        ? or(generatePhraseAlternative(random), generatePhraseAlternative(random))
        : generatePhraseAlternative(random),
    ),
  );

const generateQuery = (random: Random, depth: number): TsQueryNode => {
  const choice = random.below(100);
  if (depth === 0 || choice < 30) {
    return generateLexeme(random);
  }
  if (choice < 40) {
    return generateExcept(random);
  }
  if (choice < 55) {
    return generatePhrase(random);
  }
  if (choice < 73) {
    return and(...generateItems(random, () => generateQuery(random, depth - 1)));
  }
  if (choice < 96) {
    return or(...generateItems(random, () => generateQuery(random, depth - 1)));
  }
  return choice < 98 ? TRUE : FALSE;
};

const generateCases = (seed: number, count: number): readonly TsQueryCase[] => {
  const random = makeRandom(seed);
  return Array.from({ length: count }, (_, index) => ({
    prefix: index % 2 === 0 ? '' : SCOPE_PREFIX,
    query: generateQuery(random, 3),
    vector: generateVector(random),
  }));
};

const title = vectorOf({
  'f:1z': [],
  'm:2s': [at(1, 'A'), at(7)],
  't:cervene': [at(2, 'A')],
  "t:o'neil": [at(4, 'B')],
  't:s': [at(8)],
  't:triko': [at(1, 'A'), at(7)],
  'u:xl': [],
});
const empty: LexemeVector = new Map();

/** The PostgreSQL rules the evaluator states explicitly, each pinned by one case. */
const pinnedCases: readonly TsQueryCase[] = [
  // Quoting survives the round trip, with and without the scope prefix.
  { prefix: '', query: lexeme("t:o'neil"), vector: title },
  { prefix: SCOPE_PREFIX, query: lexeme("t:o'", true), vector: title },
  { prefix: '', query: lexeme('t:a\\', true), vector: vectorOf({ 't:a\\b': [at(1)] }) },
  { prefix: SCOPE_PREFIX, query: lexeme('t:(x):*'), vector: vectorOf({ 't:(x):*': [] }) },
  // Exact and prefix matching under the scope prefix (scope isolation has its own test below).
  { prefix: SCOPE_PREFIX, query: lexeme('t:trik', true), vector: title },
  { prefix: SCOPE_PREFIX, query: lexeme('t:trik'), vector: title },
  // Weight restriction, on positions and on a positionless lexeme.
  { prefix: '', query: lexeme('t:triko', false, 'A'), vector: title },
  { prefix: '', query: lexeme("t:o'neil", false, 'A'), vector: title },
  { prefix: '', query: lexeme('t:s', false, 'ABC'), vector: title },
  { prefix: '', query: lexeme('u:xl', false, 'A'), vector: title },
  { prefix: '', query: lexeme('f:', true, 'AB'), vector: title },
  // Phrases: adjacency, the gap between values, weight-filtered positions, alternatives.
  { prefix: '', query: phrase(lexeme('t:triko'), lexeme('t:cervene')), vector: title },
  { prefix: '', query: phrase(lexeme('t:cervene'), lexeme('t:triko')), vector: title },
  { prefix: '', query: phrase(lexeme('t:cervene'), lexeme("t:o'neil")), vector: title },
  { prefix: '', query: phrase(lexeme('t:triko', false, 'A'), lexeme('t:s')), vector: title },
  { prefix: '', query: phrase(or(lexeme('t:zzz'), lexeme('m:2s')), lexeme('t:s')), vector: title },
  { prefix: SCOPE_PREFIX, query: phrase(lexeme('m:', true), lexeme('t:c', true)), vector: title },
  // Phrases over positionless lexemes are undecidable and therefore never match.
  { prefix: '', query: phrase(lexeme('t:cervene'), lexeme('u:xl')), vector: title },
  { prefix: '', query: phrase(lexeme('u:xl'), lexeme('t:cervene'), lexeme('t:s')), vector: title },
  { prefix: '', query: phrase(lexeme('t:cervene'), lexeme('t:triko'), lexeme('u:xl')), vector: title },
  { prefix: '', query: phrase(lexeme('t:triko'), lexeme('t:cervene'), lexeme('u:xl')), vector: title },
  { prefix: '', query: phrase(lexeme('u:xl'), lexeme('t:zzz')), vector: title },
  { prefix: '', query: phrase(or(lexeme('t:triko'), lexeme('f:1z')), lexeme('t:s')), vector: title },
  { prefix: '', query: phrase(or(lexeme('m:2s'), lexeme('u:xl')), lexeme('t:cervene')), vector: title },
  {
    prefix: SCOPE_PREFIX,
    query: phrase(lexeme('t:tri', true), lexeme('t:cervene')),
    vector: vectorOf({ 't:cervene': [at(2)], 't:tri': [], 't:triko': [at(1)] }),
  },
  // Exclusion is local to the position, including inside a phrase alternative.
  { prefix: '', query: except(lexeme('m:2s'), lexeme('t:trik', true)), vector: title },
  {
    prefix: SCOPE_PREFIX,
    query: phrase(or(lexeme('t:zzz'), except(lexeme('m:2s'), lexeme('t:absent'))), lexeme('t:s')),
    vector: title,
  },
  {
    prefix: SCOPE_PREFIX,
    query: phrase(except(lexeme('m:2s'), lexeme('t:trik', true)), lexeme('t:s')),
    vector: title,
  },
  // Constants, also on the empty vector.
  { prefix: '', query: TRUE, vector: title },
  { prefix: SCOPE_PREFIX, query: FALSE, vector: title },
  { prefix: '', query: TRUE, vector: empty },
  { prefix: '', query: FALSE, vector: empty },
  { prefix: '', query: lexeme('t:', true), vector: empty },
  { prefix: '', query: and(lexeme('t:triko'), or(FALSE, phrase(lexeme('t:triko'), FALSE))), vector: title },
  {
    prefix: '',
    query: phrase(or(lexeme('t:x'), except(lexeme('m:a'), lexeme('t:b'))), lexeme('t:y')),
    vector: vectorOf({ 't:b': [], 't:x': [at(1)], 't:y': [at(2)] }),
  },
];

interface ScopeCase {
  readonly query: TsQueryNode;
  readonly queryPrefix: string;
  readonly vectorPrefix: string;
}

/** The same matching lexeme, asked in the scope of the vector and in another scope. */
const scopeCases: readonly ScopeCase[] = [
  { query: lexeme('t:triko'), queryPrefix: SCOPE_PREFIX, vectorPrefix: SCOPE_PREFIX },
  { query: lexeme('t:trik', true), queryPrefix: SCOPE_PREFIX, vectorPrefix: SCOPE_PREFIX },
  { query: lexeme('t:triko'), queryPrefix: OTHER_SCOPE_PREFIX, vectorPrefix: SCOPE_PREFIX },
  { query: lexeme('t:trik', true), queryPrefix: OTHER_SCOPE_PREFIX, vectorPrefix: SCOPE_PREFIX },
  { query: lexeme('t:triko'), queryPrefix: '', vectorPrefix: SCOPE_PREFIX },
  { query: lexeme('t:trik', true), queryPrefix: '', vectorPrefix: SCOPE_PREFIX },
  { query: lexeme('t:triko'), queryPrefix: SCOPE_PREFIX, vectorPrefix: '' },
  { query: lexeme('t:trik', true), queryPrefix: SCOPE_PREFIX, vectorPrefix: '' },
  { query: phrase(lexeme('t:triko'), lexeme('t:cervene')), queryPrefix: SCOPE_PREFIX, vectorPrefix: SCOPE_PREFIX },
  {
    query: phrase(lexeme('t:triko'), lexeme('t:cervene')),
    queryPrefix: OTHER_SCOPE_PREFIX,
    vectorPrefix: SCOPE_PREFIX,
  },
];

interface MatchRow {
  readonly lexemes: number;
  readonly matched: boolean;
  readonly ordinal: number;
}

const MATCH_STATEMENT = `
  select c.ordinal::integer as ordinal,
         (c.vector::tsvector @@ c.query::tsquery) as matched,
         length(c.vector::tsvector)::integer as lexemes
    from unnest($1::text[], $2::text[]) with ordinality as c(vector, query, ordinal)
   order by c.ordinal`;

interface NodeCountRow {
  readonly nodes: number;
}

const NODE_COUNT_STATEMENT = 'select numnode($1::tsquery)::integer as nodes';

/** 128 three-byte characters: the longest token, 387 stored bytes per occurrence. */
const WIDE_LEXEME = lexeme(`t:${'€'.repeat(128)}`);
const WIDE_OPERANDS = 2709;
/** Fills the storage limit to the byte: 2,709 * 387 + 193 = 1,048,576. */
const storageLimitOperands = [
  ...Array.from({ length: WIDE_OPERANDS }, () => WIDE_LEXEME),
  lexeme(`t:${'€'.repeat(63)}a`),
];
const storageLimitQuery = or(...storageLimitOperands);
/** Under the operand cap, over the storage limit. */
const oversizedQuery = or(...storageLimitOperands, WIDE_LEXEME);

const chunksOf = <Item>(items: readonly Item[], size: number): readonly (readonly Item[])[] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

/** What PostgreSQL answers for every case of a batch, compared with the pure evaluator. */
const compareBatch = Effect.fn('SearchStructuredTsQueryTest.compareBatch')(function* compareBatch(
  client: PgClient.PgClient,
  cases: readonly TsQueryCase[],
) {
  const vectors = cases.map((item) => renderTsVector(item.vector, item.prefix));
  const queries = cases.map((item) => renderTsQuery(item.query, item.prefix));
  const rows = yield* queryEffect<MatchRow>(client, MATCH_STATEMENT, [vectors, queries]);
  expect(rows).toHaveLength(cases.length);
  return cases.map((item, index) => {
    const row = rows[index];
    return {
      evaluated: evaluateTsQuery(item.query, item.vector),
      expectedLexemes: item.vector.size,
      lexemes: row?.lexemes,
      postgres: row?.matched,
      query: queries[index],
      vector: vectors[index],
    };
  });
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('search structured tsquery', (suite) => {
  suite.effect('PostgreSQL parses every rendered vector and query and answers the pinned cases', () =>
    Effect.gen(function* pinnedTsQueryCases() {
      const { runtime } = yield* testDatabaseClients;
      const outcomes = yield* compareBatch(runtime, pinnedCases);
      expect(outcomes.filter((outcome) => outcome.lexemes !== outcome.expectedLexemes)).toStrictEqual([]);
      expect(outcomes.filter((outcome) => outcome.postgres !== outcome.evaluated)).toStrictEqual([]);
      expect(outcomes.map((outcome) => outcome.postgres)).toStrictEqual([
        true,
        true,
        true,
        true,
        true,
        false,
        true,
        false,
        false,
        true,
        true,
        true,
        false,
        false,
        false,
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        true,
        false,
        true,
        false,
        true,
        false,
        false,
        false,
        true,
      ]);
    }),
  );

  suite.effect('a lexeme of one scope never matches the same lexeme asked in another scope', () =>
    Effect.gen(function* scopeIsolationCases() {
      const { runtime } = yield* testDatabaseClients;
      const vectors = scopeCases.map((item) => renderTsVector(title, item.vectorPrefix));
      const queries = scopeCases.map((item) => renderTsQuery(item.query, item.queryPrefix));
      const rows = yield* queryEffect<MatchRow>(runtime, MATCH_STATEMENT, [vectors, queries]);
      expect(rows.map((row) => row.lexemes)).toStrictEqual(scopeCases.map(() => title.size));
      expect(rows.map((row) => row.matched)).toStrictEqual([
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        true,
        false,
      ]);
    }),
  );

  suite.effect('PostgreSQL @@ equals evaluateTsQuery over generated vectors and queries', () =>
    Effect.gen(function* generatedTsQueryCases() {
      const { runtime } = yield* testDatabaseClients;
      const cases = generateCases(1599, GENERATED_CASES);
      const batches = yield* Effect.forEach(chunksOf(cases, BATCH_SIZE), (batch) => compareBatch(runtime, batch));
      const outcomes = batches.flat();
      expect(outcomes).toHaveLength(GENERATED_CASES);
      expect(outcomes.filter((outcome) => outcome.lexemes !== outcome.expectedLexemes)).toStrictEqual([]);
      expect(outcomes.filter((outcome) => outcome.postgres !== outcome.evaluated)).toStrictEqual([]);
      // The generator must exercise both answers, not prove agreement on one of them only.
      const matched = outcomes.filter((outcome) => outcome.evaluated).length;
      expect(matched).toBeGreaterThan(GENERATED_CASES / 5);
      expect(matched).toBeLessThan((GENERATED_CASES * 4) / 5);
    }),
  );

  suite.effect('PostgreSQL casts a query at the storage limit and refuses one measured over it', () =>
    Effect.gen(function* storageLimitCases() {
      const { runtime } = yield* testDatabaseClients;
      expect(measureTsQuery(storageLimitQuery)).toStrictEqual({
        operands: WIDE_OPERANDS + 1,
        storageBytes: TSQUERY_MAX_STORAGE_BYTES,
      });
      const rows = yield* queryEffect<NodeCountRow>(runtime, NODE_COUNT_STATEMENT, [renderTsQuery(storageLimitQuery)]);
      // Every operand and every operator between two of them is one node.
      expect(rows.map((row) => row.nodes)).toStrictEqual([2 * WIDE_OPERANDS + 1]);

      expect(measureTsQuery(oversizedQuery)).toStrictEqual({
        operands: WIDE_OPERANDS + 2,
        storageBytes: TSQUERY_MAX_STORAGE_BYTES + 1,
      });
      const refused = yield* Effect.exit(
        queryEffect<NodeCountRow>(runtime, NODE_COUNT_STATEMENT, [renderTsQuery(oversizedQuery)]),
      );
      const error = Exit.isFailure(refused)
        ? refused.cause.pipe(Cause.findErrorOption, Option.getOrUndefined)
        : undefined;
      expect(error?.reason.cause).toMatchObject({ message: expect.stringContaining('value is too big in tsquery') });
    }),
  );
});
