/*
 * How the Catalog selection rules reach the rows they decide from. A rule states its question once, as equalities on
 * one table. The question is answered either by its own query, or from rows loaded in advance for many Products at
 * once. Loaded rows answer only questions they are complete for; every other question runs its own query, so a missing
 * load costs a round trip and never changes an answer.
 */
import type { InferSelectModel, SQL } from 'drizzle-orm';
import { and, eq, getTableColumns, inArray, isNull, or } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { Effect } from 'effect';
import type { DateTime } from 'effect';

import {
  attributeDefinitionRevisions,
  attributeDefinitions,
  attributeValueItems,
  attributeValueRevisions,
  attributeValueSets,
  controlledAttributeValueRevisions,
  controlledAttributeValues,
  productAttributeApplicability,
  productAttributeApplicabilityRevisions,
  productConfigurationDefinitions,
  productLocalizedFactRevisions,
  productLocalizedFacts,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypeUntypedDecisions,
  productTypes,
  productUnitRuleRevisions,
  productUnits,
  productVariantAxes,
  productVariantAxisAllowanceEvents,
  productVariantAxisAllowedValues,
  productVariantAxisEvents,
  productVariants,
  products,
  setCompositions,
  variantUnitDivisibility,
} from '../database/schema.ts';
import type { readCategoryRows } from './catalog-selection-category-rows.ts';

/** The tables whose rows can be loaded in advance. */
const catalogRowTables = {
  attributeDefinitionRevisions,
  attributeDefinitions,
  attributeValueItems,
  attributeValueRevisions,
  attributeValueSets,
  controlledAttributeValueRevisions,
  controlledAttributeValues,
  productAttributeApplicability,
  productAttributeApplicabilityRevisions,
  productConfigurationDefinitions,
  productLocalizedFactRevisions,
  productLocalizedFacts,
  products,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypes,
  productTypeUntypedDecisions,
  productUnitRuleRevisions,
  productUnits,
  productVariantAxes,
  productVariantAxisAllowanceEvents,
  productVariantAxisAllowedValues,
  productVariantAxisEvents,
  productVariants,
  setCompositions,
  variantUnitDivisibility,
} as const;

type CatalogRowTable = keyof typeof catalogRowTables;
type CatalogRow<Name extends CatalogRowTable> = InferSelectModel<(typeof catalogRowTables)[Name]>;

type Value = string | number | boolean | null;

/** Equalities on one table's columns; a list means any of its values. `tenantId` is always one of them. */
export type CatalogRowMatch<Name extends CatalogRowTable> = {
  readonly [Key in keyof CatalogRow<Name>]?: Extract<CatalogRow<Name>[Key], Value> | readonly Value[];
} & { readonly tenantId: string };

/**
 * How the rules' share lock on a Product's Variants meets a row another transaction holds for writing: absent, it waits
 * for it; `noWait` fails the read instead.
 */
export interface CatalogVariantLockWait {
  readonly noWait: true;
}

export interface CatalogRows {
  /**
   * The Category classification rows of every loaded Product, read at the first question about one of them. The share
   * lock that read takes keeps every Category write out until the transaction ends, so asking again would answer the
   * same rows. Absent when every question runs its own query.
   */
  readonly categories?: {
    readonly productIds: ReadonlySet<string>;
    readonly read: ReturnType<typeof readCategoryRows>;
  };
  /** The instant the loaded rows were asked for. Absent when every question runs its own query. */
  readonly observedAt?: DateTime.Utc;
  /**
   * The rows of one table equal to `match`. `query` receives that condition for the case the rows were not loaded;
   * `fromLoaded` turns a loaded row into what the query selects.
   */
  readonly read: <Name extends CatalogRowTable, Selected, Failure, Requirements>(
    table: Name,
    match: CatalogRowMatch<Name>,
    query: (condition: SQL | undefined) => Effect.Effect<Selected[], Failure, Requirements>,
    fromLoaded: (row: CatalogRow<Name>) => Selected,
  ) => Effect.Effect<Selected[], Failure, Requirements>;
  /** For the one locking question on `productVariants`, which always runs its own query. */
  readonly variantLockWait?: CatalogVariantLockWait | undefined;
}

/** For a question whose query selects whole rows. */
export const wholeRow = <Row>(row: Row): Row => row;

type Equalities = ReadonlyMap<string, Value | readonly Value[]>;

const isList = (value: Value | readonly Value[]): value is readonly Value[] => Array.isArray(value);

const valuesOf = (value: Value | readonly Value[]): readonly Value[] => (isList(value) ? value : [value]);

const equalitiesOf = <Name extends CatalogRowTable>(match: CatalogRowMatch<Name>): Equalities =>
  new Map(
    Object.entries<Value | readonly Value[] | undefined>(match).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, value] as const],
    ),
  );

const columnCondition = (column: PgColumn, value: Value | readonly Value[]): SQL | undefined => {
  if (value === null) {
    return isNull(column);
  }
  if (!isList(value)) {
    return eq(column, value);
  }
  const present = value.filter((item) => item !== null);
  return present.length === value.length ? inArray(column, present) : or(isNull(column), inArray(column, present));
};

/** The SQL form of a match, so the query and the loaded rows answer the same question. */
const catalogRowCondition = (table: CatalogRowTable, equalities: Equalities): SQL | undefined =>
  and(
    ...Object.entries<PgColumn>(getTableColumns(catalogRowTables[table])).flatMap(([key, column]) => {
      const value = equalities.get(key);
      return value === undefined ? [] : [columnCondition(column, value)];
    }),
  );

/** Every question runs its own query inside the caller's transaction. */
export const queriedCatalogRows: CatalogRows = {
  read: (table, match, query) => query(catalogRowCondition(table, equalitiesOf(match))),
};

/**
 * PostgreSQL compares a uuid by value; loaded rows are compared by their text, which is lower case. A differently
 * spelled uuid is therefore left to the database.
 */
const differentlySpelledUuid = /^(?=.*[A-F])[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/u;

const keyText = <Item>(values: readonly Item[]): string => values.join('|');

/** The key columns a set of loaded rows is complete for, and the key values it was loaded for. */
export interface CatalogRowCoverage<Name extends CatalogRowTable> {
  /** Empty for rows loaded for the whole Tenant. */
  readonly columns: readonly (keyof CatalogRow<Name> & string)[];
  readonly keys: readonly (readonly Value[])[];
}

interface LoadedRow<Name extends CatalogRowTable> {
  /** The row's columns by name, for matching. */
  readonly fields: ReadonlyMap<string, unknown>;
  /** Its place in the load, whose order an answer keeps. */
  readonly position: number;
  readonly row: CatalogRow<Name>;
}

interface LoadedTable<Name extends CatalogRowTable> {
  readonly coverages: readonly {
    readonly columns: readonly string[];
    readonly keys: ReadonlySet<string>;
    /** The rows under each key, so that a question looks only at the rows of the keys it names. */
    readonly rowsByKey: ReadonlyMap<string, readonly LoadedRow<Name>[]>;
  }[];
}

type LoadedTables = { [Name in CatalogRowTable]?: LoadedTable<Name> };

const keyCombinations = (columns: readonly string[], equalities: Equalities): readonly (readonly Value[])[] | null => {
  let combinations: (readonly Value[])[] = [[]];
  for (const column of columns) {
    const value = equalities.get(column);
    if (value === undefined || value === null) {
      return null;
    }
    const values = valuesOf(value);
    combinations = combinations.flatMap((combination) => values.map((item) => [...combination, item]));
  }
  return combinations;
};

/** The rows under the keys a question names, in the order of the load, or `null` when no coverage holds them all. */
const rowsUnderKeys = <Name extends CatalogRowTable>(
  coverages: LoadedTable<Name>['coverages'],
  equalities: Equalities,
): readonly LoadedRow<Name>[] | null => {
  if (
    [...equalities.values()].some((value) => valuesOf(value).some((item) => differentlySpelledUuid.test(String(item))))
  ) {
    return null;
  }
  for (const { columns, keys, rowsByKey } of coverages) {
    const combinations = keyCombinations(columns, equalities);
    if (combinations !== null) {
      const named = [...new Set(combinations.map(keyText))];
      if (named.every((key) => keys.has(key))) {
        const found = named.flatMap((key) => rowsByKey.get(key) ?? []);
        return named.length > 1 ? found.toSorted((left, right) => left.position - right.position) : found;
      }
    }
  }
  return null;
};

const equalTo = (fields: ReadonlyMap<string, unknown>, equalities: Equalities): boolean =>
  [...equalities].every(([key, value]) => {
    const field = fields.get(key);
    return valuesOf(value).some((item) => item === field);
  });

const rowsByKeyOf = <Name extends CatalogRowTable>(rows: readonly LoadedRow<Name>[], columns: readonly string[]) =>
  Map.groupBy(rows, ({ fields }) => keyText(columns.map((column) => fields.get(column))));

/** One table's rows for one Tenant, complete for each stated coverage and in the order the rules expect. */
export interface CatalogTableLoad<Name extends CatalogRowTable> {
  readonly coverages: readonly CatalogRowCoverage<Name>[];
  readonly rows: readonly CatalogRow<Name>[];
  readonly table: Name;
}

export interface CatalogRowLoads {
  readonly add: <Name extends CatalogRowTable>(load: CatalogTableLoad<Name>) => void;
  /** The loaded rows as an answer source; a question outside them runs its query. */
  readonly rows: (observedAt: DateTime.Utc) => CatalogRows;
}

/** Collects the rows of one load of one Tenant. A load answers one assessment pass; it is never kept for a later one. */
export const catalogRowLoads = (tenantId: string): CatalogRowLoads => {
  const tables: LoadedTables = {};
  /** The loaded rows equal to the match, or `null` when they cannot answer it. */
  const answer = <Name extends CatalogRowTable>(table: Name, equalities: Equalities): CatalogRow<Name>[] | null => {
    const loaded: LoadedTables[Name] = tables[table];
    const candidates =
      loaded === undefined || equalities.get('tenantId') !== tenantId
        ? null
        : rowsUnderKeys<Name>(loaded.coverages, equalities);
    if (candidates === null) {
      return null;
    }
    const found: CatalogRow<Name>[] = [];
    for (const { fields, row } of candidates) {
      if (equalTo(fields, equalities)) {
        found.push(row);
      }
    }
    return found;
  };
  const read: CatalogRows['read'] = (table, match, query, fromLoaded) =>
    Effect.suspend(() => {
      const equalities = equalitiesOf(match);
      const found = answer(table, equalities);
      return found === null
        ? query(catalogRowCondition(table, equalities))
        : Effect.succeed(found.map((row) => fromLoaded(row)));
    });
  return {
    add: <Name extends CatalogRowTable>({ coverages, rows, table }: CatalogTableLoad<Name>) => {
      const entries = rows.map((row, position): LoadedRow<Name> => ({
        fields: new Map(Object.entries(row)),
        position,
        row,
      }));
      const loaded: LoadedTable<Name> = {
        coverages: coverages.map(({ columns, keys }) => ({
          columns,
          keys: new Set(keys.map(keyText)),
          rowsByKey: rowsByKeyOf(entries, columns),
        })),
      };
      Object.assign(tables, { [table]: loaded });
    },
    rows: (observedAt) => ({ observedAt, read }),
  };
};
