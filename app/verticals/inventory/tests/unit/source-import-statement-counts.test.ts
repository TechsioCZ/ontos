import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Match, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { getActionServiceFactory } from '../../../../packages/core-runtime/src/actions/definition.ts';
import { getReadServiceFactory } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { SourceStockPositionResolutionRequestSchema } from '../../shared/apis/source-stock-position-resolution.ts';
import type { SourceStockPositionRowResolution } from '../../shared/apis/source-stock-position-resolution.ts';
import { importSourceAssertionAction } from '../../src/actions/import-source-assertion.action.ts';
import {
  prepareSourceProvisioningServices,
  provisionSourceStockItemAction,
} from '../../src/actions/provision-source-stock-item.action.ts';
import {
  handleProvisionSourceStockItemsBulk,
  prepareSourceProvisioningBulkServices,
} from '../../src/actions/provision-source-stock-items-bulk.action.ts';
import {
  sourceStockPositionResolutionHandler,
  sourceStockPositionResolutionRead,
} from '../../src/api/source-stock-position-resolution.read.ts';
import { importSourceAssertionOwnerAuthorizationOverlay } from '../../src/persistence/import-source-assertion-owner-authorization.ts';
import { provisionSourceStockItem } from '../../src/services/source-provisioning.service.ts';
import { StockItemSavepoints } from '../../src/services/stock-item-savepoints.service.ts';
import { ledgerScope, lockedRowsOf, recordStatements } from '../support/statement-ledger.ts';
import type { LedgerRow, LedgerStatement, LedgerTables } from '../support/statement-ledger.ts';
import {
  importOf,
  inventoryTables,
  itemKeyOf,
  locationKeyOf,
  observationOf,
  positionIdOf,
  provisionInputOf,
  provisioningInvocationOf,
  qualification,
} from '../support/source-import-ledger-world.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * What a Symmy import costs Inventory, counted through the real Action and read factories. Every `before` number was
 * measured by this same ledger on the code of commit 3aab9a6290e; the assertions hold the `after`.
 */

const compositionRevision = 'a'.repeat(64);
const layers = Layer.merge(NodeCrypto.layer, UnrecordedStaffWritersLive);

const provision = (tables: LedgerTables, item: number, locations: number) =>
  recordStatements(tables, (transaction) =>
    getActionServiceFactory(provisionSourceStockItemAction)(transaction, ledgerScope, compositionRevision).pipe(
      Effect.flatMap((ports) =>
        provisionSourceStockItem(ports, {
          actionInvocationId: provisioningInvocationOf(item),
          input: provisionInputOf(item, locations),
        }),
      ),
    ),
  );

/** The same as Core runs it: prepared before the Tenant lock, then the statements under it. */
const provisionPrepared = Effect.fn('SourceImportStatementCounts.provisionPrepared')(function* provisionPrepared(
  tables: LedgerTables,
  item: number,
  locations: number,
) {
  const input = provisionInputOf(item, locations);
  const actionInvocationId = provisioningInvocationOf(item);
  const factory = yield* prepareSourceProvisioningServices(input, { actionInvocationId });
  const prepare = Option.getOrThrow(Option.fromUndefinedOr(factory.beforeTenantLock));
  const { statements, value } = yield* recordStatements(tables, (transaction) =>
    Effect.gen(function* attempt() {
      const reader = { scope: transaction.scope, select: transaction.select };
      const locked = yield* prepare(reader, ledgerScope, compositionRevision);
      const ports = yield* locked(transaction, ledgerScope, compositionRevision);
      return yield* provisionSourceStockItem(ports, { actionInvocationId, input });
    }),
  );
  return { before: statements.slice(0, 3), under: statements.slice(3), value };
});

const unexpected = () => Effect.die('A bulk provisioning emits no event');
const itemByItem: StockItemSavepoints['Service']['attemptEach'] = (items, attempt) =>
  Effect.forEach(items, (item) => Effect.result(attempt(item)), { concurrency: 1 });
const provisionBulkPrepared = Effect.fn('SourceImportStatementCounts.provisionBulkPrepared')(
  function* provisionBulkPrepared(count: number) {
    const items = Array.from({ length: count }, (_, index) => ({
      itemKey: BulkOwnerActionItemKeySchema.make(`effect-${index + 1}`),
      payload: provisionInputOf(index + 1, 2),
    }));
    const actionInvocationId = provisioningInvocationOf(1);
    const factory = yield* prepareSourceProvisioningBulkServices({ items }, { actionInvocationId });
    const prepare = Option.getOrThrow(Option.fromUndefinedOr(factory.beforeTenantLock));
    const attempt = Effect.fnUntraced(function* attempt(transaction: ScopedTransactionExecutor) {
      const reader = { scope: transaction.scope, select: transaction.select };
      const locked = yield* prepare(reader, ledgerScope, compositionRevision);
      return yield* handleProvisionSourceStockItemsBulk(
        { items },
        {
          actionInvocationId,
          addDomainEvent: unexpected,
          addOutboxMessage: unexpected,
          compositionRevision,
          recordAuditEvidence: () => Effect.void,
          recordDataAccess: () => Effect.void,
          scope: ledgerScope,
          services: yield* locked(transaction, ledgerScope, compositionRevision),
        },
      );
    });
    return yield* recordStatements(inventoryTables({ items: 0, locations: 2 }), attempt).pipe(
      Effect.provideService(StockItemSavepoints, { attemptEach: itemByItem }),
    );
  },
);

const kindsOf = (statements: readonly LedgerStatement[]) => ({
  inserts: statements.filter(({ kind }) => kind === 'insert').length,
  selects: statements.filter(({ kind }) => kind === 'select').length,
  total: statements.length,
  updates: statements.filter(({ kind }) => kind === 'update').length,
});

it.layer(layers, { excludeTestServices: true })('source stock item provisioning', (suite) => {
  // Before: 30 statements and 10 row locks for one location, 42 and 16 for two; then 18 and 5 for any number.
  for (const locations of [1, 2, 8]) {
    suite.effect(`provisions a new item at ${locations} locations with 14 statements and 4 row locks`, () =>
      Effect.gen(function* freshItem() {
        const { rowsOf, statements, value } = yield* provision(inventoryTables({ items: 0, locations }), 1, locations);

        expect(value.positions.map(({ disposition, locationKey }) => [locationKey, disposition])).toEqual(
          Array.from({ length: locations }, (_, index) => [locationKeyOf(index + 1), 'ESTABLISHED']),
        );
        expect(rowsOf('stock_positions')).toHaveLength(locations);
        expect(kindsOf(statements)).toEqual({ inserts: 5, selects: 9, total: 14, updates: 0 });
        expect(lockedRowsOf(statements)).toEqual([
          'backend_configurations key share',
          'stock_locations share',
          'catalog_to_stock_bindings update',
          'stock_items update',
        ]);
      }).pipe(withStandInDatabaseClock),
    );
  }

  suite.effect(
    'reads the policy, the receipt and the item before the Tenant lock, and sends 11 statements under it',
    () =>
      Effect.gen(function* preparedItem() {
        const { before, under, value } = yield* provisionPrepared(inventoryTables({ items: 0, locations: 2 }), 1, 2);
        expect(value.stockItem.disposition).toBe('ESTABLISHED');
        expect(before.map(({ table }) => table).toSorted()).toEqual([
          'source_provisioning_policies',
          'source_stock_item_provisionings',
          'stock_items',
        ]);
        expect(lockedRowsOf(before)).toEqual([]);
        expect(kindsOf(under)).toEqual({ inserts: 5, selects: 6, total: 11, updates: 0 });
        expect(under[0]).toMatchObject({ lock: 'key share', table: 'backend_configurations' });
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect(
    'provisions the items of a bulk call each with the statements of a single one under the Tenant lock',
    () =>
      Effect.gen(function* preparedBulk() {
        const { statements, value } = yield* provisionBulkPrepared(3);
        expect(value.items.map(({ itemKey, outcome }) => [itemKey, outcome])).toEqual([
          ['effect-1', 'COMPLETED'],
          ['effect-2', 'COMPLETED'],
          ['effect-3', 'COMPLETED'],
        ]);
        // Each item keeps a receipt of its own: three are read before the lock and eleven statements follow under it.
        expect(lockedRowsOf(statements.slice(0, 9))).toEqual([]);
        expect(kindsOf(statements.slice(9))).toEqual({ inserts: 15, selects: 18, total: 33, updates: 0 });
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect('adopts under the Tenant lock what it met before it', () =>
    Effect.gen(function* knownItem() {
      const { value } = yield* provisionPrepared(inventoryTables({ items: 1, locations: 1 }), 1, 1);
      expect(value.stockItem.disposition).toBe('ADOPTED');
      expect(value.positions.map(({ disposition }) => disposition)).toEqual(['ADOPTED']);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('serializes one item key under one policy, and never the whole backend configuration', () =>
    Effect.gen(function* narrowLock() {
      const { statements } = yield* provision(inventoryTables({ items: 0, locations: 1 }), 1, 1);
      const [first, second] = statements;
      expect(first?.table).toBe('source_provisioning_policies');
      // Before: `for update` on this row, which every provisioning and every stock import of the backend shares.
      expect(second).toMatchObject({ lock: 'key share', table: 'backend_configurations' });
      expect(second?.sql).toContain('pg_advisory_xact_lock(hashtextextended(');
      expect(second?.params).toContainEqual(expect.stringMatching(/:AKROS-1$/u));
      expect(lockedRowsOf(statements)).not.toContain('backend_configurations update');
    }).pipe(withStandInDatabaseClock),
  );
});

const resolve = (rows: readonly (readonly [item: number, location: number])[], tables: LedgerTables) =>
  recordStatements(tables, (transaction) =>
    Effect.gen(function* resolveRows() {
      const services = yield* getReadServiceFactory(sourceStockPositionResolutionRead)(
        transaction,
        ledgerScope,
        compositionRevision,
      );
      const [own, ...further] = rows.map(([item, location]) => ({
        itemKey: itemKeyOf(item),
        locationKey: locationKeyOf(location),
      }));
      const request = yield* Schema.decodeUnknownEffect(SourceStockPositionResolutionRequestSchema)({
        ...qualification,
        ...own,
        furtherRows: further,
      });
      return yield* sourceStockPositionResolutionHandler(request, { services });
    }),
  ).pipe(
    Effect.map(({ statements, value }) => ({
      resultCount: value.evidence.resultCount,
      rows: [
        value.result,
        ...(value.result.furtherResolutions ?? []),
      ] satisfies readonly SourceStockPositionRowResolution[],
      statements,
    })),
  );

const answerOf = (row: SourceStockPositionRowResolution) =>
  Match.value(row).pipe(
    Match.tag('RESOLVED', ({ positionRef }) => positionRef.resourceId),
    Match.tag('UNRESOLVED', ({ reason }) => reason),
    Match.exhaustive,
  );

describe('source stock position resolution', () => {
  it.live('resolves 128 item and location pairs with the 6 statements of one pair', () =>
    Effect.gen(function* setBased() {
      const tables = inventoryTables({ items: 64, locations: 2 });
      const pairs = Array.from({ length: 128 }, (_, index) => [Math.floor(index / 2) + 1, (index % 2) + 1] as const);
      const batch = yield* resolve(pairs, tables);
      const single = yield* resolve(pairs.slice(0, 1), tables);

      expect(batch.rows.map(answerOf)).toEqual(pairs.map(([item, location]) => positionIdOf(item, location)));
      expect(batch.resultCount).toBe(128);
      // Before: 9 statements for each pair, so 1,152 for these 128 over 128 requests.
      expect(single.statements).toHaveLength(6);
      expect(batch.statements).toHaveLength(6);
      expect(batch.statements.map(({ table }) => table)).toEqual([
        'source_provisioning_policies',
        'backend_configurations',
        'external_stock_correlations',
        'stock_locations',
        'stock_items',
        'stock_positions',
      ]);
      expect(lockedRowsOf(batch.statements)).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.live('answers every row by itself, in request order, whatever the other rows miss', () =>
    Effect.gen(function* rowReasons() {
      const seeded = inventoryTables({ items: 6, locations: 3 });
      const change = (table: string, column: string, id: string, next: LedgerRow) =>
        (seeded[table] ?? []).map((row) => (row[column] === id ? { ...row, ...next } : row));
      const ambiguous = (seeded['external_stock_correlations'] ?? []).find(
        (row) => row['external_value'] === itemKeyOf(4),
      );
      const foreign = { ...ambiguous, external_value: itemKeyOf(9), namespace: 'another-erp' };
      const tables: LedgerTables = {
        ...seeded,
        external_stock_correlations: [
          ...(seeded['external_stock_correlations'] ?? []),
          { ...ambiguous, correlation_id: '00000006-0000-4000-8000-000000000099' },
          foreign,
        ],
        stock_items: change(
          'stock_items',
          'exact_selection_meaning_id',
          'catalog-variant:00000008-0000-4000-8000-000000000003',
          {
            lifecycle_state: 'RETIRED',
            retired_at: '2026-11-22T08:00:00.000Z',
            revision: 2,
          },
        ),
        stock_locations: change('stock_locations', 'display_name', 'Sklad 3', { lifecycle_state: 'RETIRED' }),
        stock_positions: change('stock_positions', 'stock_position_id', positionIdOf(5, 1), {
          ended_at: '2026-11-22T08:00:00.000Z',
          lifecycle_state: 'HISTORICAL',
        }).filter((row) => row['stock_position_id'] !== positionIdOf(6, 1)),
      };
      const answers = yield* resolve(
        [
          [1, 1],
          [1, 9],
          [1, 3],
          [9, 1],
          [4, 1],
          [3, 1],
          [5, 1],
          [6, 1],
          [2, 2],
          [1, 1],
        ],
        tables,
      );
      expect(answers.rows.map(answerOf)).toEqual([
        positionIdOf(1, 1),
        'LOCATION_NOT_ALLOWED',
        'LOCATION_NOT_ALLOWED',
        'ITEM_NOT_PROVISIONED',
        'ITEM_CORRELATION_AMBIGUOUS',
        'STOCK_ITEM_RETIRED',
        'POSITION_NOT_CURRENT',
        'POSITION_NOT_FOUND',
        positionIdOf(2, 2),
        positionIdOf(1, 1),
      ]);
      expect(answers.resultCount).toBe(3);
      expect(answers.statements).toHaveLength(6);
    }).pipe(withStandInDatabaseClock),
  );
});

type Import = ReturnType<typeof importOf>;

/** One stock row as Core runs it: the owner's admission of the Position, then the Action's import. */
const importRow = Effect.fn('SourceImportStatementCounts.importRow')(function* importRow(
  transaction: ScopedTransactionExecutor,
  input: Import,
) {
  const { authorizationTargetRef } = input.payload;
  const admitted = yield* importSourceAssertionOwnerAuthorizationOverlay.authorize(transaction, {
    capabilityKey: 'commerce.inventory.source-assertion.import',
    operation: 'action',
    operationAt: DateTime.makeUnsafe('2026-11-21T09:30:00.000Z'),
    operationKey: 'commerce.inventory.import-source-assertion',
    ownerFacts: {
      inventoryPositionModuleId: authorizationTargetRef.moduleId,
      inventoryPositionResourceId: authorizationTargetRef.resourceId,
      inventoryPositionResourceType: authorizationTargetRef.resourceType,
      inventoryPositionTenantId: authorizationTargetRef.tenantId,
    },
    owningModuleKey: 'commerce.inventory',
    scope: ledgerScope,
    targets: [],
  });
  const operations = yield* getActionServiceFactory(importSourceAssertionAction)(
    transaction,
    ledgerScope,
    compositionRevision,
  );
  const { items } = yield* operations.importBatch(input);
  return { admitted, statuses: items.map(({ status }) => status) };
});

const importRows = (tables: LedgerTables, inputs: readonly Import[]) =>
  recordStatements(tables, (transaction) =>
    Effect.forEach(inputs, (input) => importRow(transaction, input), { concurrency: 1 }),
  );

/** The Position of item 1 holds a figure staff counted, so the source's own figure has to replace it. */
const countedByHand = (): LedgerTables => {
  const tables = inventoryTables({ items: 1, locations: 1 });
  return {
    ...tables,
    stock_positions: (tables['stock_positions'] ?? []).map((row) => ({
      ...row,
      on_hand_amount: '9',
      on_hand_evidence_ref: 'manual:count',
      on_hand_observed_at: '2026-11-21T08:30:00.000Z',
      on_hand_state: 'CURRENT',
    })),
  };
};

const first = observationOf({ amount: '5', revision: '1' });
const second = observationOf({ amount: '7', observedAt: '2026-11-21T10:00:00.000Z', revision: '2' });

it.layer(layers, { excludeTestServices: true })('stock observation import', (suite) => {
  suite.effect('lands the first figure of a Position with 13 statements, all under the lock of that one Position', () =>
    Effect.gen(function* firstFigure() {
      const { statements, value } = yield* importRows(inventoryTables({ items: 1, locations: 1 }), [
        importOf(1, first),
      ]);

      expect(value).toEqual([{ admitted: 'allowed', statuses: ['ACCEPTED'] }]);
      // Before: 21 statements, with the same two locks of the same row.
      expect(kindsOf(statements)).toEqual({ inserts: 2, selects: 11, total: 13, updates: 0 });
      expect(lockedRowsOf(statements)).toEqual(['stock_positions update', 'stock_positions update']);
      expect(statements[0]).toMatchObject({ lock: 'update', table: 'stock_positions' });
      expect(statements[0]?.sql).toMatch(/ for update of "stock_positions"$/u);
    }),
  );

  // The Position lock makes concurrent imports of one Position run one after the other, in either order.
  for (const [order, imports, statuses] of [
    ['the later observation commits last', [first, second], ['ACCEPTED', 'ACCEPTED']],
    ['the later observation commits first', [second, first], ['ACCEPTED', 'STALE']],
  ] as const) {
    suite.effect(`keeps the later observation when ${order}`, () =>
      Effect.gen(function* laterWins() {
        const { rowsOf, value } = yield* importRows(
          countedByHand(),
          imports.map((observation, index) => importOf(index + 1, observation)),
        );
        expect(value.flatMap((row) => row.statuses)).toEqual(statuses);
        expect(rowsOf('stock_positions')[0]).toMatchObject({
          on_hand_amount: '7',
          on_hand_evidence_ref: second.ownerEvidenceRef,
        });
      }).pipe(withStandInDatabaseClock),
    );
  }

  suite.effect('does not bring back an older figure when its accepted observation is sent again', () =>
    Effect.gen(function* olderRepeat() {
      const { rowsOf, value } = yield* importRows(countedByHand(), [
        importOf(1, first),
        importOf(2, second),
        importOf(3, first),
      ]);
      expect(value.flatMap(({ statuses }) => statuses)).toEqual(['ACCEPTED', 'ACCEPTED', 'DUPLICATE']);
      // Before: the repeat wrote 5 over 7.
      expect(rowsOf('stock_positions')[0]).toMatchObject({ on_hand_amount: '7' });
    }).pipe(withStandInDatabaseClock),
  );
});
