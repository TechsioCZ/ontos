import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'effect-rstest';

const appRoot = path.resolve(import.meta.dirname, '../..');

/** Every routine in schema `trust` is owned by the migration admin, a superuser on Zerops. */
const TRUST_FUNCTION = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+"?trust"?\./giu;
const BODY_START = /\bAS\s+(?<tag>\$[a-z_]*\$)/iu;
const PINNED_SEARCH_PATH = /\bSET\s+search_path\s*=\s*pg_catalog\s*,\s*pg_temp\b/iu;
const DYNAMIC_SQL = /\bEXECUTE\b/iu;

/** Comments and string literals cannot run SQL, so they are not searched for `EXECUTE`. */
const executableText = (body: string): string =>
  body
    .replaceAll(/--[^\n]*/gu, '')
    .replaceAll(/\/\*[\s\S]*?\*\//gu, '')
    .replaceAll(/'(?:[^']|'')*'/gu, "''");

interface TrustRoutineDefinition {
  readonly body: string;
  readonly header: string;
  readonly name: string;
}

/** Splits each `CREATE FUNCTION trust.*` into its header (up to `AS $tag$`) and its dollar-quoted body. */
const trustDefinitions = (sql: string): readonly (TrustRoutineDefinition | null)[] =>
  [...sql.matchAll(TRUST_FUNCTION)].map((match) => {
    const rest = sql.slice(match.index + match[0].length);
    const start = BODY_START.exec(rest);
    const tag = start?.groups?.['tag'];
    if (start === null || tag === undefined) {
      return null;
    }
    const bodyStart = start.index + start[0].length;
    const bodyEnd = rest.indexOf(tag, bodyStart);
    if (bodyEnd === -1) {
      return null;
    }
    return {
      body: rest.slice(bodyStart, bodyEnd),
      header: rest.slice(0, start.index),
      name: rest.slice(0, rest.indexOf('(')).replaceAll('"', '').trim(),
    };
  });

it('pins search_path and uses only static SQL in every trust routine a migration defines', () => {
  const violations: string[] = [];
  let definitions = 0;

  for (const file of globSync('{apps,packages,verticals}/*/drizzle*/**/*.sql', { cwd: appRoot })) {
    for (const definition of trustDefinitions(readFileSync(path.join(appRoot, file), 'utf-8'))) {
      if (definition === null) {
        violations.push(`${file}: a trust routine has no dollar-quoted body to check`);
        continue;
      }
      definitions += 1;
      if (!PINNED_SEARCH_PATH.test(definition.header)) {
        violations.push(`${file}: trust.${definition.name} does not SET search_path = pg_catalog, pg_temp`);
      }
      if (DYNAMIC_SQL.test(executableText(definition.body))) {
        violations.push(`${file}: trust.${definition.name} runs dynamic SQL (EXECUTE)`);
      }
    }
  }

  expect(definitions).toBeGreaterThan(0);
  expect(violations).toStrictEqual([]);
});
