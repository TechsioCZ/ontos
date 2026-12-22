import type { SQL, Table } from 'drizzle-orm';
import { getTableName } from 'drizzle-orm';
import { Effect, Predicate } from 'effect';

import type { listCustomerRecords } from '../../src/services/customer-list-persistence.service.ts';

/** The transaction the customer list and counterparty identity reads take: only its `select`. */
export type CustomerListSelectTransaction = Parameters<typeof listCustomerRecords>[0];

type HarnessRows = readonly object[];
type HarnessEntry =
  | HarnessRows
  | ((window: { readonly limit?: number | undefined; readonly offset?: number | undefined }) => HarnessRows);

interface HarnessChain extends Effect.Effect<HarnessRows> {
  readonly from: (table: Table) => HarnessChain;
  readonly innerJoin: (table: Table, condition?: SQL | undefined) => HarnessChain;
  readonly leftJoin: (table: Table, condition?: SQL | undefined) => HarnessChain;
  readonly limit: (limit: number) => HarnessChain;
  readonly offset: (offset: number) => HarnessChain;
  readonly orderBy: (...columns: readonly SQL[]) => HarnessChain;
  readonly where: (condition: SQL) => HarnessChain;
}

export interface RecordedCustomerListSelect {
  readonly limit: number | undefined;
  readonly offset: number | undefined;
  readonly ordered: boolean;
}

/**
 * The narrow Drizzle native Effect select surface the customer-list persistence service uses: each `select` answers
 * the next queued rows (or a function of the page window), and the harness records the tables, conditions, ordering
 * and page bounds each select asked for.
 */
export const customerListSelectHarness = (selects: readonly HarnessEntry[]) => {
  const queue = [...selects];
  const selectedTables: string[] = [];
  const conditions: SQL[] = [];
  const selectsLog: RecordedCustomerListSelect[] = [];
  const select = () => {
    const entry: HarnessEntry = queue.shift() ?? [];
    let limit: number | undefined;
    let offset: number | undefined;
    let ordered = false;
    const log: RecordedCustomerListSelect = {
      get limit() {
        return limit;
      },
      get offset() {
        return offset;
      },
      get ordered() {
        return ordered;
      },
    };
    selectsLog.push(log);
    const resolve = (): HarnessRows => (Predicate.isFunction(entry) ? entry({ limit, offset }) : entry);
    const effect = Effect.suspend(() => Effect.succeed(resolve()));
    // SAFETY: the fluent select surface only implements the exact methods customer-list persistence calls.
    const chain = Object.assign(effect, {
      from: (table: Table) => {
        selectedTables.push(getTableName(table));
        return chain;
      },
      innerJoin: (table: Table) => {
        selectedTables.push(getTableName(table));
        return chain;
      },
      leftJoin: (table: Table) => {
        selectedTables.push(getTableName(table));
        return chain;
      },
      limit: (value: number) => {
        limit = value;
        return chain;
      },
      offset: (value: number) => {
        offset = value;
        return chain;
      },
      orderBy: (..._columns: unknown[]) => {
        ordered = true;
        return chain;
      },
      where: (condition: SQL) => {
        conditions.push(condition);
        return chain;
      },
    }) as HarnessChain;
    return chain;
  };
  // SAFETY: the harness implements precisely the select fluent methods the customer-list persistence service calls.
  // eslint-disable-next-line anti-slop/no-chained-type-assertions -- Drizzle's full select builder is narrowed to the fluent methods this service calls. expires: 2026-12-31.
  const transaction = { select } as unknown as CustomerListSelectTransaction;
  return { conditions, selectedTables, selectsLog, transaction };
};
