// A parser accepts any name. This finds the names of a statement that neither the schema nor the statement defines.
import { getColumns } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Schema } from 'effect';
import { parseSync } from 'libpg-query';

import {
  catalogHeads,
  marketProductOffers,
  marketSettings,
  priceTiers,
  products,
  productVariants,
  stockMovements,
} from '../../src/database/schema.ts';

/** The columns of a table; null: a derived table, whose columns are not listed. */
type ColumnNames = ReadonlySet<string> | null;
type Names = ReadonlyMap<string, ColumnNames>;

const stored: ReadonlyMap<string, ColumnNames> = new Map(
  [catalogHeads, marketProductOffers, marketSettings, priceTiers, products, productVariants, stockMovements].map(
    (table) => {
      const { name, schema } = getTableConfig(table);
      return [`${schema}.${name}`, new Set(Object.values(getColumns(table)).map((column) => column.name))];
    },
  ),
);

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const isObject = Schema.is(Schema.JsonObject);
const isList = Schema.is(Schema.Array(Schema.Json));
const Alias = Schema.Struct({ aliasname: Schema.String });
const isTable = Schema.is(
  Schema.Struct({
    RangeVar: Schema.Struct({
      alias: Schema.optionalKey(Alias),
      relname: Schema.String,
      schemaname: Schema.optionalKey(Schema.String),
    }),
  }),
);
const isJoin = Schema.is(Schema.Struct({ JoinExpr: Schema.Struct({ larg: Schema.Json, rarg: Schema.Json }) }));
const isDerived = Schema.is(Schema.Struct({ alias: Alias }));
const isQuery = Schema.is(Schema.Struct({ fromClause: Schema.Array(Schema.Json) }));
const isColumn = Schema.is(
  Schema.Struct({
    ColumnRef: Schema.Struct({
      fields: Schema.Array(Schema.Struct({ String: Schema.Struct({ sval: Schema.String }) })),
    }),
  }),
);

const resolves = (path: readonly string[], levels: readonly Names[]) => {
  const column = path.at(-1) ?? '';
  const table = path.at(-2);
  const candidates =
    table === undefined
      ? levels.flatMap((names) => [...names.values()])
      : [levels.find((names) => names.has(table))?.get(table)];
  return candidates.some((columns) => columns === null || columns?.has(column) === true);
};

/** `table …` and `column …` for every name of the statement that resolves to nothing. */
export const unresolvedNames = (statement: string): readonly string[] => {
  const missing = new Set<string>();
  const sourcesOf = (entry: Schema.Json): (readonly [string, ColumnNames])[] => {
    if (isTable(entry)) {
      const { alias, relname, schemaname } = entry.RangeVar;
      const table = schemaname === undefined ? relname : `${schemaname}.${relname}`;
      const columns = stored.get(table);
      if (columns === undefined) {
        missing.add(`table ${table}`);
      }
      return [[alias?.aliasname ?? relname, columns ?? null]];
    }
    if (isJoin(entry)) {
      return [entry.JoinExpr.larg, entry.JoinExpr.rarg].flatMap(sourcesOf);
    }
    return isObject(entry)
      ? Object.values(entry).flatMap((source) => (isDerived(source) ? [[source.alias.aliasname, null] as const] : []))
      : [];
  };
  const visit = (node: Schema.Json, outer: readonly Names[]): void => {
    if (isColumn(node)) {
      const path = node.ColumnRef.fields.map((field) => field.String.sval);
      if (!resolves(path, outer)) {
        missing.add(`column ${path.join('.')}`);
      }
      return;
    }
    const levels = isQuery(node) ? [new Map(node.fromClause.flatMap(sourcesOf)), ...outer] : outer;
    if (isList(node)) {
      for (const child of node) {
        visit(child, levels);
      }
    } else if (isObject(node)) {
      for (const child of Object.values(node)) {
        visit(child, levels);
      }
    }
  };
  visit(decodeJson(JSON.stringify(parseSync(statement))), []);
  return [...missing];
};
