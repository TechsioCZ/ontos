import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'effect-rstest';

/**
 * Every routine in schema `trust` runs as the migration admin, a superuser on Zerops, so its body must be static SQL:
 * no PL/pgSQL `EXECUTE`. Ownership, SECURITY DEFINER and the pinned search_path are proven on a real database by the
 * catalog audit in scripts/database-trust-audit/report.mts, so this check reads only the routine bodies.
 */
const appRoot = path.resolve(import.meta.dirname, '../..');
const MIGRATION_SQL = /^(?:apps|packages|verticals)\/[^/]+\/drizzle[^/]*\/.+\.sql$/u;

type Token =
  | { readonly kind: 'identifier'; readonly text: string }
  | { readonly kind: 'punctuation'; readonly text: string }
  | { readonly kind: 'string'; readonly text: string }
  | { readonly kind: 'word'; readonly text: string };

const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/uy;
const unquote = (text: string, quote: string) => text.slice(1, -1).replaceAll(quote + quote, quote);

/** Sticky lexer rules tried in order at one index; a rule without a token skips whitespace and line comments. */
const LEXER_RULES: readonly (readonly [pattern: RegExp, token: (text: string) => Token | null])[] = [
  [/\s+|--[^\n]*/uy, () => null],
  [/[Ee]'(?:[^'\\]|\\.|'')*'/uy, (text) => ({ kind: 'string', text: unquote(text.slice(1), "'") })],
  [/'(?:[^']|'')*'/uy, (text) => ({ kind: 'string', text: unquote(text, "'") })],
  [/"(?:[^"]|"")*"/uy, (text) => ({ kind: 'identifier', text: unquote(text, '"') })],
  [/[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*/uy, (text) => ({ kind: 'word', text })],
];

interface Lexeme {
  readonly next: number;
  readonly token: Token | null;
}

/** The index just after a (possibly nested) block comment that starts at `start`. */
const afterBlockComment = (sql: string, start: number): number => {
  let depth = 0;
  let index = start;
  do {
    const open = sql.indexOf('/*', index);
    const close = sql.indexOf('*/', index);
    if (close === -1) {
      return sql.length;
    }
    if (open !== -1 && open < close) {
      depth += 1;
      index = open + 2;
    } else {
      depth -= 1;
      index = close + 2;
    }
  } while (depth > 0);
  return index;
};

/** One lexeme at `index`: its token (none for whitespace and comments) and the index after it. */
const lexeme = (sql: string, index: number): Lexeme => {
  if (sql.startsWith('/*', index)) {
    return { next: afterBlockComment(sql, index), token: null };
  }
  DOLLAR_TAG.lastIndex = index;
  const tag = DOLLAR_TAG.exec(sql)?.[0];
  if (tag !== undefined) {
    const close = sql.indexOf(tag, index + tag.length);
    const end = close === -1 ? sql.length : close;
    return { next: end + tag.length, token: { kind: 'string', text: sql.slice(index + tag.length, end) } };
  }
  for (const [pattern, token] of LEXER_RULES) {
    pattern.lastIndex = index;
    const text = pattern.exec(sql)?.[0];
    if (text !== undefined) {
      return { next: index + text.length, token: token(text) };
    }
  }
  return { next: index + 1, token: { kind: 'punctuation', text: sql.charAt(index) } };
};

/**
 * A minimal PostgreSQL lexer: comments (`--`, nested block comments) are dropped; single-quoted (with `''` and `E'\\'`
 * escapes) and dollar-quoted strings (closed only by the same tag) become one string token; quoted identifiers keep
 * their exact text.
 */
const tokenize = (sql: string): readonly Token[] => {
  const tokens: Token[] = [];
  let index = 0;
  while (index < sql.length) {
    const { next, token } = lexeme(sql, index);
    if (token !== null) {
      tokens.push(token);
    }
    index = next;
  }
  return tokens;
};

/** Each statement ends at a `;` outside comments, strings and quoted identifiers. */
const statements = (tokens: readonly Token[]): readonly (readonly Token[])[] => {
  const result: Token[][] = [[]];
  for (const token of tokens) {
    if (token.kind === 'punctuation' && token.text === ';') {
      result.push([]);
    } else {
      result.at(-1)?.push(token);
    }
  }
  return result.filter((statement) => statement.length > 0);
};

const isWord = (token: Token | undefined, ...words: readonly string[]) =>
  token?.kind === 'word' && words.includes(token.text.toUpperCase());

/** Unquoted names fold to lower case; quoted names keep their exact text; anything else is no name. */
const nameOf = (token: Token | undefined): string | null => {
  if (token?.kind === 'word') {
    return token.text.toLowerCase();
  }
  return token?.kind === 'identifier' ? token.text : null;
};

interface TrustRoutine {
  readonly body: string | null;
  readonly name: string;
}

/** The `trust` routine one statement creates, with its quoted body, or nothing for any other statement. */
const trustRoutine = (statement: readonly Token[]): TrustRoutine | undefined => {
  let index = isWord(statement[0], 'CREATE') ? 1 : -1;
  if (isWord(statement[index], 'OR') && isWord(statement[index + 1], 'REPLACE')) {
    index += 2;
  }
  if (index === -1 || !isWord(statement[index], 'FUNCTION', 'PROCEDURE')) {
    return undefined;
  }
  const [schema, dot, routine] = statement.slice(index + 1, index + 4);
  const name = nameOf(routine);
  if (nameOf(schema) !== 'trust' || dot?.text !== '.' || name === null) {
    return undefined;
  }
  let depth = 0;
  for (const [position, token] of statement.entries()) {
    depth += token.text === '(' && token.kind === 'punctuation' ? 1 : 0;
    depth -= token.text === ')' && token.kind === 'punctuation' ? 1 : 0;
    const next = statement[position + 1];
    if (depth === 0 && isWord(token, 'AS') && next?.kind === 'string') {
      return { body: next.text, name };
    }
  }
  return { body: null, name };
};

/** Every trust routine in one migration that has no quoted body or runs `EXECUTE` outside comments and literals. */
const dynamicTrustRoutines = (file: string, sql: string): readonly string[] =>
  statements(tokenize(sql)).flatMap((statement) => {
    const routine = trustRoutine(statement);
    if (routine === undefined) {
      return [];
    }
    if (routine.body === null) {
      return [`${file}: trust.${routine.name} has no quoted body to check`];
    }
    return tokenize(routine.body).some((token) => isWord(token, 'EXECUTE'))
      ? [`${file}: trust.${routine.name} runs dynamic SQL (EXECUTE)`]
      : [];
  });

it('reads each trust routine as its own bounded definition', () => {
  const sql = String.raw`
CREATE FUNCTION trust.static_one() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- EXECUTE 'drop table x';
  /* EXECUTE /* nested */ format('x') */
  RAISE NOTICE 'EXECUTE %', E'it\'s EXECUTE';
  PERFORM $q$ EXECUTE inside a custom tag $q$;
END $$;
CREATE OR REPLACE FUNCTION public.not_trust() RETURNS void LANGUAGE plpgsql AS $$ BEGIN EXECUTE 'x'; END $$;
CREATE
  OR REPLACE PROCEDURE "trust"  .  "Quoted_Dynamic"() LANGUAGE plpgsql AS $body$
BEGIN eXeCuTe format('select %L', $$x$$); END $body$;
CREATE FUNCTION trust.after_dynamic() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
CREATE FUNCTION "trust".sql_body() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END;
`;
  expect(dynamicTrustRoutines('fixture.sql', sql)).toStrictEqual([
    'fixture.sql: trust.Quoted_Dynamic runs dynamic SQL (EXECUTE)',
    'fixture.sql: trust.sql_body has no quoted body to check',
  ]);
});

it('uses only static SQL in every trust routine a migration defines', () => {
  const migrations = execFileSync('/usr/bin/git', ['ls-files', '-z', '--', '*.sql'], {
    cwd: appRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((file) => MIGRATION_SQL.test(file) && existsSync(path.join(appRoot, file)));
  const sources = migrations.map((file) => ({ file, sql: readFileSync(path.join(appRoot, file), 'utf-8') }));
  const routines = sources.flatMap(({ sql }) =>
    statements(tokenize(sql)).flatMap((statement) => trustRoutine(statement) ?? []),
  );
  expect(routines.length).toBeGreaterThan(0);
  expect(sources.flatMap(({ file, sql }) => dynamicTrustRoutines(file, sql))).toStrictEqual([]);
});
