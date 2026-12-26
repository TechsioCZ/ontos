import { expect, it } from 'effect-rstest';
import { Effect, Exit, Schema } from 'effect';
import { scopedKeys } from '../../src/database/schema.ts';
import { CatalogSchema, verifySnapshot, verifyTables } from '../../scripts/verify-db-schema.mts';

const state = { financialPlanEntries: [], invoices: [] };
const row = { revision: 0, state };

it.effect('accepts a fully migrated scope before any record set has been seeded', () =>
  Effect.gen(function* verifyPredicate() {
    expect(Exit.isSuccess(yield* Effect.exit(verifySnapshot([], false)))).toBe(true);
  }),
);
it.effect('fails seeded acceptance when the record set is absent', () =>
  Effect.gen(function* verifyPredicate() {
    expect(Exit.isFailure(yield* Effect.exit(verifySnapshot([], true)))).toBe(true);
  }),
);
it.effect('validates a present record set in both readiness and seeded modes', () =>
  Effect.gen(function* verifyPredicate() {
    expect(Exit.isSuccess(yield* Effect.exit(verifySnapshot([row], false)))).toBe(true);
    expect(Exit.isSuccess(yield* Effect.exit(verifySnapshot([row], true)))).toBe(true);
  }),
);
it.effect('does not treat a malformed existing record set as an empty scope', () =>
  Effect.gen(function* verifyPredicate() {
    expect(Exit.isFailure(yield* Effect.exit(verifySnapshot([{ revision: 0, state: {} }], false)))).toBe(true);
  }),
);
it.effect('rejects an invalid revision and multiple visible record sets', () =>
  Effect.gen(function* verifyPredicate() {
    expect(Exit.isFailure(yield* Effect.exit(verifySnapshot([{ ...row, revision: -1 }], false)))).toBe(true);
    expect(Exit.isFailure(yield* Effect.exit(verifySnapshot([row, row], false)))).toBe(true);
  }),
);

const stateTable = {
  checks: ['CHECK ((revision >= 0))'],
  forceRls: true,
  owner: 'admin',
  policies: ['a', 'd', 'r', 'w'],
  primaryKey: ['tenant_id', 'legal_entity_id'],
  rowSecurity: true,
  runtimeDelete: true,
  runtimeInsert: true,
  runtimeSelect: true,
  runtimeTruncate: false,
  runtimeUpdate: true,
  tableName: 'ledger_revisions',
};
const retiredTable = {
  ...stateTable,
  policies: ['r'],
  runtimeDelete: false,
  runtimeInsert: false,
  runtimeUpdate: false,
  tableName: 'finance_states',
};
const receiptTable = {
  ...stateTable,
  checks: [],
  forceRls: false,
  policies: [],
  primaryKey: ['issuer', 'audience', 'jti'],
  rowSecurity: false,
  runtimeUpdate: false,
  tableName: 'gateway_assertion_redemptions',
};
const verify = (tables: readonly (typeof stateTable)[]) =>
  Schema.decodeEffect(Schema.Array(CatalogSchema))(tables).pipe(
    Effect.flatMap((decoded) => verifyTables(decoded, 'admin')),
    Effect.exit,
  );
it.effect('requires every scoped primary key, CRUD and forced RLS, and immutable receipts', () =>
  Effect.gen(function* verifyPredicate() {
    const scoped = Object.entries(scopedKeys).map(([tableName, tail]) => ({
      ...stateTable,
      primaryKey: [...stateTable.primaryKey, ...(tail === '' ? [] : tail.split(','))],
      tableName,
    }));
    expect(Exit.isSuccess(yield* verify([...scoped, retiredTable, receiptTable]))).toBe(true);
    for (const change of [
      { runtimeInsert: true },
      { runtimeUpdate: true },
      { runtimeDelete: true },
      { runtimeTruncate: true },
      { policies: ['r', 'w'] },
      { forceRls: false },
    ]) {
      expect(Exit.isFailure(yield* verify([...scoped, { ...retiredTable, ...change }, receiptTable]))).toBe(true);
    }
    for (const entry of scoped) {
      const rest = scoped.filter((table) => table !== entry);
      for (const missing of [
        [],
        [{ ...entry, forceRls: false }],
        [{ ...entry, runtimeUpdate: false }],
        [{ ...entry, primaryKey: ['tenant_id'] }],
      ]) {
        expect(Exit.isFailure(yield* verify([...rest, ...missing, retiredTable, receiptTable]))).toBe(true);
      }
    }
    for (const change of [
      { runtimeUpdate: true },
      { runtimeInsert: false },
      { runtimeDelete: false },
      { primaryKey: ['jti'] },
    ]) {
      expect(Exit.isFailure(yield* verify([...scoped, retiredTable, { ...receiptTable, ...change }]))).toBe(true);
    }
  }),
);
