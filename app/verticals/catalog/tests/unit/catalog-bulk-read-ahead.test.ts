import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { AssignSkuPayloadSchema } from '../../shared/actions/assign-sku.ts';
import { CreateProductPayloadSchema } from '../../shared/actions/create-product.ts';
import { assignSkuServicesForScope } from '../../src/actions/assign-sku.action.ts';
import { handleAssignSkusBulk } from '../../src/actions/assign-skus-bulk.action.ts';
import { createProductServiceFactory } from '../../src/actions/create-product.action.ts';
import { handleCreateProductsBulk } from '../../src/actions/create-products-bulk.action.ts';
import { CatalogItemSavepoints } from '../../src/services/catalog-item-savepoints.service.ts';
import {
  LEDGER_INSTANT,
  ledgerPrincipalId,
  ledgerScope,
  ledgerTenantId,
  recordStatements,
} from '../support/import-statement-ledger.ts';
import type { LedgerRow, LedgerStatement } from '../support/import-statement-ledger.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const uuid = (kind: number, index: number) =>
  `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`;
const variantIdOf = (index: number) => uuid(2, index);
const source = { issuerId: 'erp', mappingRevision: 'v1', recordNamespace: 'cards', routeScope: 'route' };
const itemKeyOf = (index: number) => BulkOwnerActionItemKeySchema.make(`effect-${index}`);

type Attempts = CatalogItemSavepoints['Service']['attemptEach'];
const itemByItem: Attempts = Effect.fnUntraced(function* itemByItem(items, attempt, ahead) {
  if (ahead !== undefined) {
    yield* Effect.result(ahead);
  }
  return yield* Effect.forEach(items, (item) => Effect.result(attempt(item)), { concurrency: 1 });
});
/** Runs the items without what they read together, so each item reads for itself. */
const withoutReadAhead = (): Attempts => (items, attempt) => itemByItem(items, attempt);

const contextOf = <Services>(services: Services) => ({
  actionInvocationId: uuid(5, 1),
  addDomainEvent: () => Effect.succeed(Object.create(null)),
  addOutboxMessage: () => Effect.void,
  compositionRevision: 'a'.repeat(64),
  recordAuditEvidence: () => Effect.void,
  recordDataAccess: () => Effect.void,
  scope: ledgerScope,
  services,
});

const base = { tenant_id: ledgerTenantId };
const recordRow = (index: number, change: LedgerRow = {}): LedgerRow => ({
  ...base,
  acting_principal_id: ledgerPrincipalId,
  action_invocation_id: uuid(5, 2),
  entity_kind: 'VARIANT',
  intent_fingerprint: 'fingerprint',
  issuer_id: source.issuerId,
  mapping_revision: source.mappingRevision,
  product_id: uuid(1, index),
  record_id: `variant:${index}`,
  record_namespace: source.recordNamespace,
  recorded_at: LEDGER_INSTANT,
  route_scope: source.routeScope,
  variant_id: variantIdOf(index),
  ...change,
});
const heldSku = (index: number, code: string): LedgerRow => ({
  ...base,
  current_revision: 1,
  display_code: code,
  normalized_code: code,
  package_definition_id: null,
  product_id: uuid(1, index),
  state: 'CURRENT',
  updated_at: LEDGER_INSTANT,
  variant_id: variantIdOf(index),
});
const indexes = (count: number) => Array.from({ length: count }, (_, index) => index + 1);
const cardsOf = (count: number, [product, variant]: readonly [string, string]) => ({
  catalog_source_correlations: indexes(count).map((index) => recordRow(index)),
  product_variants: indexes(count).map((index) => ({
    ...base,
    current_revision: 1,
    lifecycle_state: variant,
    product_id: uuid(1, index),
    variant_id: variantIdOf(index),
  })),
  products: indexes(count).map((index) => ({
    ...base,
    current_revision: 1,
    lifecycle_state: product,
    product_id: uuid(1, index),
  })),
});

const drafts = (count: number) => cardsOf(count, ['DRAFT', 'WORK_IN_PROGRESS']);
/** Cards staff may give a code too. */
const activeCards = (count: number) => cardsOf(count, ['ACTIVE', 'ACTIVE']);

interface SkuCommand {
  readonly code: string;
  /** A command without a source record, as staff send it. */
  readonly plain?: boolean;
  readonly route?: string;
  readonly variant: number;
}
const skuItems = (commands: readonly SkuCommand[]) =>
  commands.map(({ code, plain = false, route = source.routeScope, variant }, index) => ({
    itemKey: itemKeyOf(index),
    payload: Schema.decodeUnknownSync(AssignSkuPayloadSchema)({
      code,
      evidenceRefs: ['fixture:erp'],
      expectedRevision: 0,
      reason: 'Symmy product import',
      ...(!plain && { sourceCorrelation: { ...source, recordId: `variant:${variant}`, routeScope: route } }),
      target: { kind: 'VARIANT', tenantId: ledgerTenantId, variantId: variantIdOf(variant) },
    }),
  }));
const assignSkus = (
  tables: Parameters<typeof recordStatements>[0],
  commands: readonly SkuCommand[],
  attemptEach: Attempts = itemByItem,
) =>
  recordStatements(tables, (transaction) =>
    assignSkuServicesForScope(transaction, ledgerScope).pipe(
      Effect.flatMap((services) => handleAssignSkusBulk({ items: skuItems(commands) }, contextOf(services))),
    ),
  ).pipe(Effect.provideService(CatalogItemSavepoints, { attemptEach }));

const cardOf = (key: number, record: number) => ({
  itemKey: itemKeyOf(key),
  payload: Schema.decodeUnknownSync(CreateProductPayloadSchema)({
    name: `Card ${record}`,
    sourceCorrelation: { ...source, initialVariantRecordId: `variant:${record}`, recordId: `product:${record}` },
  }),
});
const createCards = (records: readonly number[], attemptEach: Attempts = itemByItem) =>
  recordStatements({}, (transaction) =>
    createProductServiceFactory(transaction, ledgerScope).pipe(
      Effect.flatMap((services) =>
        handleCreateProductsBulk({ items: records.map((record, key) => cardOf(key, record)) }, contextOf(services)),
      ),
    ),
  ).pipe(Effect.provideService(CatalogItemSavepoints, { attemptEach }));

/** The rows a run leaves, without the instants it wrote them at. */
const rowsOf = (tables: ReadonlyMap<string, readonly LedgerRow[]>) =>
  [...tables].map(([table, rows]) => ({
    rows: rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !column.endsWith('_at')))),
    table,
  }));
type SkuAnswer = Effect.Success<ReturnType<typeof handleAssignSkusBulk>>['items'][number];
/** The result of a completed item, or the code it was refused with. */
const answerOf = (item: SkuAnswer) => {
  if (item.outcome === 'COMPLETED') {
    return item.result;
  }
  return item.outcome === 'REFUSED' ? item.refusal.code : item.outcome;
};
/** These columns of the rows the first Variant has in `table`. */
const codesOf = (tables: ReadonlyMap<string, readonly LedgerRow[]>, table: string, columns: readonly string[]) =>
  (tables.get(table) ?? []).flatMap((row) =>
    row['variant_id'] === variantIdOf(1) ? [columns.map((column) => row[column])] : [],
  );
const readsOf = (statements: readonly LedgerStatement[], table: string) =>
  statements.filter((statement) => statement.kind === 'select' && statement.table === table).length;

it.layer(Layer.merge(NodeCrypto.layer, UnrecordedStaffWritersLive), { excludeTestServices: true })((suite) => {
  suite.effect('resolves the source records of sixteen creations in one statement', () =>
    Effect.gen(function* creations() {
      const together = yield* createCards(indexes(16));
      const alone = yield* createCards(indexes(16), withoutReadAhead());
      const outcomes = indexes(16).map(() => 'COMPLETED');
      expect(together.value.items.map(({ outcome }) => outcome)).toEqual(outcomes);
      expect(alone.value.items.map(({ outcome }) => outcome)).toEqual(outcomes);
      expect(readsOf(together.statements, 'catalog_source_correlations')).toBe(1);
      expect(readsOf(alone.statements, 'catalog_source_correlations')).toBe(16);
      expect([alone.statements.length, together.statements.length]).toEqual([112, 97]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('answers a record named twice in one call with the Product its first item created', () =>
    Effect.gen(function* twice() {
      const { statements, tables, value } = yield* createCards([1, 1, 2, 3]);
      const created = value.items.map((item) =>
        item.outcome === 'COMPLETED' ? item.result.product.productRef.resourceId : item.outcome,
      );
      expect(created[1]).toBe(created[0]);
      expect(created[2]).not.toBe(created[0]);
      expect(tables.get('products')).toHaveLength(3);
      // The second item asks again: what was read ahead is from before the first one wrote.
      expect(readsOf(statements, 'catalog_source_correlations')).toBe(2);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('reads the records and Current codes of sixteen Variants in two statements', () =>
    Effect.gen(function* assignments() {
      const commands = indexes(16).map((variant) => ({ code: `SKU-${variant}`, variant }));
      const together = yield* assignSkus(drafts(16), commands);
      const alone = yield* assignSkus(drafts(16), commands, withoutReadAhead());
      expect(together.value).toEqual(alone.value);
      expect(together.value.items.map(({ outcome }) => outcome)).toEqual(indexes(16).map(() => 'COMPLETED'));
      expect(rowsOf(together.tables)).toEqual(rowsOf(alone.tables));
      expect(readsOf(together.statements, 'catalog_source_correlations')).toBe(1);
      expect(readsOf(together.statements, 'commercial_sku_reservations')).toBe(1);
      expect(alone.statements.length - together.statements.length).toBe(30);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('decides every kind of SKU item as each would decide alone', () =>
    Effect.gen(function* mixed() {
      const cards = drafts(6);
      const tables = {
        ...cards,
        // Variant 4 was written by another principal, Variant 5 has no record, Variant 1 has one on a second route.
        catalog_source_correlations: [
          ...cards.catalog_source_correlations.filter((_, index) => index !== 3 && index !== 4),
          recordRow(4, { acting_principal_id: uuid(6, 1) }),
          recordRow(1, { route_scope: 'route-2' }),
        ],
        commercial_sku_reservations: [heldSku(2, 'SAME'), heldSku(3, 'OLD')],
      };
      const commands = [
        { code: 'FIRST', variant: 1 },
        { code: 'SAME', variant: 2 },
        { code: 'NEW', variant: 3 },
        { code: 'FOREIGN', variant: 4 },
        { code: 'ABSENT', variant: 5 },
        // The first item gave this Variant its code, so this one is a rename and no second assignment.
        { code: 'SECOND', route: 'route-2', variant: 1 },
        // The qualified parts exist, but not together.
        { code: 'MIXED', route: 'route-2', variant: 6 },
      ];
      const together = yield* assignSkus(tables, commands);
      const alone = yield* assignSkus(tables, commands, withoutReadAhead());
      expect(together.value).toEqual(alone.value);
      expect(rowsOf(together.tables)).toEqual(rowsOf(alone.tables));
      expect(together.value.items.map(({ outcome }) => outcome)).toEqual([
        'COMPLETED',
        'COMPLETED',
        'COMPLETED',
        'REFUSED',
        'REFUSED',
        'COMPLETED',
        'REFUSED',
      ]);
      const kinds = together.tables.get('commercial_sku_assignment_revisions')?.map((row) => row['change_kind']);
      expect(kinds).toEqual(['ASSIGN', 'RENAME', 'RENAME', 'RENAME', 'RENAME']);
    }).pipe(withStandInDatabaseClock),
  );

  for (const { commands, held, name, results, revisions } of [
    {
      commands: [
        { code: 'A', plain: true, variant: 1 },
        { code: 'A', variant: 1 },
      ],
      held: [['A', 'CURRENT', 1]],
      name: 'the same code again as unchanged',
      results: [{ revision: 1 }, { changed: false, revision: 1 }],
      revisions: [['ASSIGN', 'A', 'CURRENT', 1]],
    },
    {
      commands: [
        { code: 'A', plain: true, variant: 1 },
        { code: 'B', variant: 1 },
      ],
      held: [
        ['A', 'HISTORICAL', 2],
        ['B', 'CURRENT', 1],
      ],
      name: 'another code as a rename',
      results: [{ revision: 1 }, { changed: true, revision: 1 }],
      revisions: [
        ['ASSIGN', 'A', 'CURRENT', 1],
        ['RENAME', 'A', 'HISTORICAL', 2],
        ['RENAME', 'B', 'CURRENT', 1],
      ],
    },
    {
      commands: [
        { code: 'A', variant: 1 },
        { code: 'B', plain: true, variant: 1 },
        { code: 'A', variant: 1 },
      ],
      held: [['A', 'CURRENT', 1]],
      name: 'a second code of staff as a conflict',
      results: [{ changed: true, revision: 1 }, 'sku_action_conflict', { changed: false, revision: 1 }],
      revisions: [['ASSIGN', 'A', 'CURRENT', 1]],
    },
  ]) {
    suite.effect(`decides ${name} when a call mixes commands with and without a source`, () =>
      Effect.gen(function* mixedCallers() {
        // Another Variant keeps the call reading ahead whatever the first one is.
        const request = [...commands, { code: 'OTHER', variant: 2 }];
        const together = yield* assignSkus(activeCards(2), request);
        const alone = yield* assignSkus(activeCards(2), request, withoutReadAhead());
        for (const { tables, value } of [together, alone]) {
          expect(value.items.slice(0, -1).map(answerOf)).toEqual(results);
          expect(codesOf(tables, 'commercial_sku_reservations', ['display_code', 'state', 'current_revision'])).toEqual(
            held,
          );
          expect(
            codesOf(tables, 'commercial_sku_assignment_revisions', [
              'change_kind',
              'display_code',
              'state',
              'revision',
            ]),
          ).toEqual(revisions);
        }
        expect(together.value).toEqual(alone.value);
        expect(rowsOf(together.tables)).toEqual(rowsOf(alone.tables));
      }).pipe(withStandInDatabaseClock),
    );
  }

  suite.effect('forgets the Current code of a Variant whatever case a command writes its id in', () =>
    Effect.gen(function* otherCase() {
      const [plain, sourced, other] = skuItems([
        { code: 'A', plain: true, variant: 1 },
        { code: 'A', variant: 1 },
        { code: 'B', variant: 2 },
      ]);
      assert.ok(plain?.payload.target.kind === 'VARIANT' && sourced && other);
      const upper = { ...plain.payload.target, variantId: 'ABCDEF00-0000-4000-8000-000000000001' };
      const lower = { ...upper, variantId: upper.variantId.toLowerCase() };
      const { statements } = yield* recordStatements(
        { catalog_source_correlations: [recordRow(1, { variant_id: lower.variantId })] },
        (transaction) =>
          assignSkuServicesForScope(transaction, ledgerScope).pipe(
            Effect.flatMap((services) =>
              handleAssignSkusBulk(
                {
                  items: [
                    { ...plain, payload: { ...plain.payload, target: upper } },
                    { ...sourced, payload: { ...sourced.payload, target: lower } },
                    other,
                  ],
                },
                contextOf(services),
              ),
            ),
          ),
      ).pipe(Effect.provideService(CatalogItemSavepoints, { attemptEach: itemByItem }));
      // Once ahead, and once more for the command that follows the staff's.
      expect(readsOf(statements, 'commercial_sku_reservations')).toBe(2);
    }).pipe(withStandInDatabaseClock),
  );
});
