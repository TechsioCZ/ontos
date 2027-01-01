import { getActionHandler, getActionServiceFactory } from '@app/core-runtime/testing/actions';
import type { CommittedActionDomainRejection } from '@app/core-runtime';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CreateProductPayloadSchema } from '../../shared/actions/create-product.ts';
import { PrepareSourceProductsBulkPayloadSchema } from '../../shared/actions/prepare-source-products-bulk.ts';
import { SetProductLocalizedFactsBulkPayloadSchema } from '../../shared/actions/set-product-localized-facts-bulk.ts';
import { createProductServiceFactory } from '../../src/actions/create-product.action.ts';
import { handleCreateProductsBulk } from '../../src/actions/create-products-bulk.action.ts';
import { prepareSourceProductsBulkAction } from '../../src/actions/prepare-source-products-bulk.action.ts';
import { setProductLocalizedFactsBulkAction } from '../../src/actions/set-product-localized-facts-bulk.action.ts';
import { catalogProductCreateFingerprint } from '../../src/persistence/catalog-source-product-intent.ts';
import type { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import { CatalogItemSavepoints } from '../../src/services/catalog-item-savepoints.service.ts';
import {
  LEDGER_INSTANT,
  ledgerPrincipalId,
  ledgerScope,
  ledgerTenantId as tenantId,
  recordCall,
  recordStatements,
} from '../support/import-statement-ledger.ts';
import type { LedgerRow, LedgerStatement, LedgerTables } from '../support/import-statement-ledger.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const CARDS = 16;
const uuid = (kind: number, index: number) =>
  `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`;
const productIdOf = (index: number) => uuid(1, index);
const variantIdOf = (index: number) => uuid(2, index);
const unitId = uuid(4, 1);
const createInvocationOf = (index: number) => uuid(6, index);
const otherPrincipal = uuid(7, 1);
const indexes = Array.from({ length: CARDS }, (_, index) => index + 1);
const refOf = (kind: string, resourceId: string, tenant: string = tenantId) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${kind}`,
  tenantId: tenant,
});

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

const creationOf = (index: number, name = `Card ${index}`) => ({
  name,
  sourceCorrelation: {
    initialVariantRecordId: `variant:${index}`,
    issuerId: 'erp',
    mappingRevision: 'v1',
    recordId: `product:${index}`,
    recordNamespace: 'cards',
    routeScope: 'route',
  },
});
const decodeCreation = Schema.decodeUnknownSync(CreateProductPayloadSchema);
const shared = { created_at: LEDGER_INSTANT, tenant_id: tenantId, updated_at: LEDGER_INSTANT };
/** The rows of cards this source created, each as far as `lifecycle` says. */
const cardsOf = Effect.fnUntraced(function* cardsOf(lifecycle: 'DRAFT' | 'READY') {
  const records = yield* Effect.forEach(
    indexes,
    Effect.fnUntraced(function* recordsOf(index) {
      const { initialVariantRecordId, issuerId, mappingRevision, recordId, recordNamespace, routeScope } =
        creationOf(index).sourceCorrelation;
      const row = {
        acting_principal_id: ledgerPrincipalId,
        action_invocation_id: createInvocationOf(index),
        intent_fingerprint: yield* catalogProductCreateFingerprint(decodeCreation(creationOf(index))),
        issuer_id: issuerId,
        mapping_revision: mappingRevision,
        product_id: productIdOf(index),
        record_namespace: recordNamespace,
        recorded_at: LEDGER_INSTANT,
        route_scope: routeScope,
        tenant_id: tenantId,
        variant_id: variantIdOf(index),
      };
      const own: readonly LedgerRow[] = [
        { ...row, entity_kind: 'PRODUCT', record_id: recordId },
        { ...row, entity_kind: 'VARIANT', record_id: initialVariantRecordId },
      ];
      return own;
    }),
    { concurrency: 1 },
  );
  const ready = lifecycle === 'READY';
  return {
    catalog_source_correlations: records.flat(),
    product_unit_rule_revisions: [{ ...shared, revision: 1, rounding: 'UP', step: '1', unit_id: unitId }],
    product_units: [{ ...shared, current_rule_revision: 1, lifecycle_state: 'ACTIVE', unit_id: unitId }],
    product_variant_axis_events: ready
      ? indexes.map((index) => ({
          ...shared,
          attribute_definition_ids: [],
          attribute_definition_revisions: [],
          axis_revision: 1,
          product_id: productIdOf(index),
        }))
      : [],
    product_variants: indexes.map((index) => ({
      ...shared,
      combination_axis_revision: ready ? 1 : null,
      combination_key: ready ? `key-${index}` : null,
      current_revision: ready ? 2 : 1,
      lifecycle_state: ready ? 'ACTIVE' : 'WORK_IN_PROGRESS',
      product_id: productIdOf(index),
      variant_id: variantIdOf(index),
    })),
    products: indexes.map((index) => ({
      ...shared,
      current_revision: 1,
      description: null,
      lifecycle_state: ready ? 'ACTIVE' : 'DRAFT',
      name: `Card ${index}`,
      product_id: productIdOf(index),
    })),
  } satisfies LedgerTables;
});

const evidence = { evidenceRefs: ['fixture:erp'], reason: 'ERP product import' };
/** What one item states: by default the card, its own Variant and the creation the source recorded for it. */
interface Stated {
  readonly creation?: ReturnType<typeof creationOf>;
  readonly product?: number;
  readonly tenant?: string;
  readonly variant?: number;
}
const commonOf = (index: number, { creation = creationOf(index), product = index, tenant }: Stated) => ({
  ...evidence,
  productRef: refOf('product', productIdOf(product), tenant),
  sourceProduct: creation,
});
const axesOf = (index: number, stated: Stated = {}) => {
  const { evidenceRefs: _refs, ...command } = commonOf(index, stated);
  return {
    command: {
      ...command,
      axes: [],
      classification: { ...evidence, kind: 'AXIS_INITIALIZATION' },
      expectedAxisRevision: 0,
    },
    step: 'AXES',
  };
};
const confirmOf = (index: number, stated: Stated = {}) => ({
  command: {
    ...commonOf(index, stated),
    expectedAxisRevision: 1,
    expectedVariantRevision: 1,
    variantRef: refOf('variant', variantIdOf(stated.variant ?? index), stated.tenant),
  },
  step: 'CONFIRM',
});
const unitOf = (index: number, stated: Stated = {}) => {
  const { productRef, ...command } = commonOf(index, stated);
  const variantRef = refOf('variant', variantIdOf(index));
  return {
    command: {
      ...command,
      divisible: false,
      expectedSources: {
        product: { resourceRef: productRef, revision: 1 },
        variant: { resourceRef: variantRef, revision: 2 },
      },
      target: {
        targetId: variantRef.resourceId,
        targetType: 'commerce.catalog.variant',
        tenantId,
        unit: refOf('product-unit', unitId),
      },
    },
    step: 'UNIT',
  };
};
const textOf = (index: number, stated: Stated = {}) => ({
  ...commonOf(index, stated),
  expectedRevision: 0,
  facts: { name: `Vrut ${index}` },
  locale: 'cs-CZ',
});
const keyed = <Payload>(payloads: readonly Payload[]) =>
  payloads.map((payload, index) => ({ itemKey: `effect-${index}`, payload }));

type Step = ReturnType<typeof axesOf | typeof confirmOf | typeof unitOf>;
const preparing = (steps: readonly Step[]) =>
  Effect.fnUntraced(function* prepareIn(transaction: Parameters<Parameters<typeof recordCall>[1]>[0]) {
    const payload = yield* Schema.decodeUnknownEffect(PrepareSourceProductsBulkPayloadSchema)({ items: keyed(steps) });
    const services = yield* getActionServiceFactory(prepareSourceProductsBulkAction)(
      transaction,
      ledgerScope,
      'a'.repeat(64),
    );
    return yield* getActionHandler(prepareSourceProductsBulkAction)(payload, contextOf(services));
  });
const prepare = (steps: readonly Step[], tables: LedgerTables) => (attemptEach: Attempts) =>
  recordStatements(tables, preparing(steps)).pipe(Effect.provideService(CatalogItemSavepoints, { attemptEach }));
/** Only what the items read together names several Products. */
const isSharedRead = (sql: string) =>
  sql.includes('"product_id" in ($2, $3') && sql.includes('"catalog_source_correlations"');
const apartFrom = (live: CatalogItemSavepoints['Service']): CatalogItemSavepoints['Service'] => ({
  attemptEach: (items, attempt) => live.attemptEach(items, attempt),
});
/** One call in the production savepoints, and how many statements it sent with every savepoint, release and rollback. */
const callOf = (steps: readonly Step[], tables: LedgerTables, how: 'apart' | 'failed' | 'together') =>
  recordCall(
    tables,
    (transaction) =>
      preparing(steps)(transaction).pipe(
        Effect.updateService(CatalogItemSavepoints, (live) => (how === 'apart' ? apartFrom(live) : live)),
      ),
    how === 'failed' ? isSharedRead : undefined,
  ).pipe(Effect.map((run) => ({ ...run, sent: run.statements.length + run.controls.length })));
const name = (payloads: readonly ReturnType<typeof textOf>[], tables: LedgerTables) => (attemptEach: Attempts) =>
  recordStatements(tables, (transaction) =>
    Effect.gen(function* naming() {
      const payload = yield* Schema.decodeUnknownEffect(SetProductLocalizedFactsBulkPayloadSchema)({
        items: keyed(payloads),
      });
      const services = yield* getActionServiceFactory(setProductLocalizedFactsBulkAction)(
        transaction,
        ledgerScope,
        'a'.repeat(64),
      );
      return yield* getActionHandler(setProductLocalizedFactsBulkAction)(payload, contextOf(services));
    }),
  ).pipe(Effect.provideService(CatalogItemSavepoints, { attemptEach }));
const create = (payloads: readonly ReturnType<typeof creationOf>[], tables: LedgerTables) => {
  const items = payloads.map((payload, index) => ({
    itemKey: BulkOwnerActionItemKeySchema.make(`effect-${index}`),
    payload: decodeCreation(payload),
  }));
  return (attemptEach: Attempts) =>
    recordStatements(tables, (transaction) =>
      createProductServiceFactory(transaction, ledgerScope).pipe(
        Effect.flatMap((services) => handleCreateProductsBulk({ items }, contextOf(services))),
      ),
    ).pipe(Effect.provideService(CatalogItemSavepoints, { attemptEach }));
};

const readsOf = (statements: readonly LedgerStatement[], table: string) =>
  statements.filter((statement) => statement.kind === 'select' && statement.table === table);
/** The rows a run leaves, without the instants it wrote them at. */
const rowsOf = (tables: ReadonlyMap<string, readonly LedgerRow[]>) =>
  [...tables].map(([table, rows]) => ({
    rows: rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !column.endsWith('_at')))),
    table,
  }));
const locksOf = (statements: readonly LedgerStatement[]) => statements.flatMap(({ lockSteps }) => lockSteps);
interface Reply {
  readonly items: readonly { readonly outcome: string }[];
}
/** How each item ended; a call refused as a whole has none. */
const outcomesOf = (reply: Reply | CommittedActionDomainRejection<CatalogPersistenceUnavailable>) =>
  'items' in reply ? reply.items.map(({ outcome }) => outcome) : [];

it.layer(Layer.merge(NodeCrypto.layer, UnrecordedStaffWritersLive), { excludeTestServices: true })((suite) => {
  suite.effect('proves the sources of sixteen cards in one statement, for every step that states them', () =>
    Effect.gen(function* everyStep() {
      const drafts = yield* cardsOf('DRAFT');
      const ready = yield* cardsOf('READY');
      const axed = { ...drafts, product_variant_axis_events: ready.product_variant_axis_events };
      for (const { alone, run } of [
        {
          alone: CARDS,
          run: prepare(
            indexes.map((index) => axesOf(index)),
            drafts,
          ),
        },
        // A confirmation asks for the record of its Variant too.
        {
          alone: 2 * CARDS,
          run: prepare(
            indexes.map((index) => confirmOf(index)),
            axed,
          ),
        },
        {
          alone: CARDS,
          run: prepare(
            indexes.map((index) => unitOf(index)),
            ready,
          ),
        },
        {
          alone: CARDS,
          run: name(
            indexes.map((index) => textOf(index)),
            drafts,
          ),
        },
      ]) {
        const together = yield* run(itemByItem);
        const apart = yield* run(withoutReadAhead());
        expect(outcomesOf(together.value)).toEqual(indexes.map(() => 'COMPLETED'));
        expect(outcomesOf(apart.value)).toEqual(outcomesOf(together.value));
        expect(rowsOf(together.tables)).toEqual(rowsOf(apart.tables));
        expect(locksOf(together.statements)).toEqual(locksOf(apart.statements));
        expect(readsOf(together.statements, 'catalog_source_correlations')).toHaveLength(1);
        expect(readsOf(apart.statements, 'catalog_source_correlations')).toHaveLength(alone);
        expect(apart.statements.length - together.statements.length).toBe(alone - 1);
      }
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses every unproven source as its item would be refused alone', () =>
    Effect.gen(function* unproven() {
      const drafts = yield* cardsOf('DRAFT');
      const { product_variant_axis_events: axes } = yield* cardsOf('READY');
      const tables = {
        ...drafts,
        catalog_source_correlations: drafts.catalog_source_correlations.flatMap((row) => {
          if (row['entity_kind'] !== 'PRODUCT') {
            return [row];
          }
          // Card 2 has no record, and the record of card 3 is another principal's.
          if (row['record_id'] === 'product:2') {
            return [];
          }
          return [row['record_id'] === 'product:3' ? { ...row, acting_principal_id: otherPrincipal } : row];
        }),
        product_variant_axis_events: axes,
      };
      const moved = creationOf(5);
      const stated: readonly (readonly [number, Stated])[] = [
        [1, {}],
        [2, {}],
        [3, {}],
        // Another text than the creation had, another mapping, and the same record on another route.
        [4, { creation: creationOf(4, 'Another card') }],
        [5, { creation: { ...moved, sourceCorrelation: { ...moved.sourceCorrelation, mappingRevision: 'v2' } } }],
        [
          6,
          {
            creation: { ...creationOf(6), sourceCorrelation: { ...creationOf(6).sourceCorrelation, routeScope: 'x' } },
          },
        ],
        // The record of one card stated for another, and the Variant of another card.
        [7, { creation: creationOf(8) }],
        [8, { variant: 9 }],
        [10, { tenant: uuid(8, 1) }],
        [99, {}],
      ];
      for (const run of [
        prepare(
          stated.map(([index, item]) => confirmOf(index, item)),
          tables,
        ),
        name(
          stated.map(([index, item]) => textOf(index, item)),
          tables,
        ),
      ]) {
        const together = yield* run(itemByItem);
        const apart = yield* run(withoutReadAhead());
        expect(together.value).toEqual(apart.value);
        expect(rowsOf(together.tables)).toEqual(rowsOf(apart.tables));
        expect(locksOf(together.statements)).toEqual(locksOf(apart.statements));
        expect(outcomesOf(together.value).slice(0, 7)).toEqual([
          'COMPLETED',
          'REFUSED',
          'REFUSED',
          'REFUSED',
          'REFUSED',
          'REFUSED',
          'REFUSED',
        ]);
        expect(outcomesOf(together.value).slice(8)).toEqual(['REFUSED', 'REFUSED']);
      }
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('takes the first record of a Variant that several routes name, and proves a repeated card again', () =>
    Effect.gen(function* repeated() {
      const drafts = yield* cardsOf('DRAFT');
      const { product_variant_axis_events: axes } = yield* cardsOf('READY');
      const [product, record] = drafts.catalog_source_correlations;
      const { sourceCorrelation } = creationOf(1);
      const second = { ...creationOf(1), sourceCorrelation: { ...sourceCorrelation, routeScope: 'second' } };
      const fingerprint = yield* catalogProductCreateFingerprint(decodeCreation(second));
      const tables = {
        ...drafts,
        catalog_source_correlations: [
          ...drafts.catalog_source_correlations,
          // The same record id on another route, of the same Product.
          { ...product, intent_fingerprint: fingerprint, route_scope: 'second' },
          { ...record, record_id: 'variant:later', recorded_at: '2026-12-01T00:00:00.000Z', route_scope: 'second' },
        ],
        product_variant_axis_events: axes,
      };
      const run = prepare([confirmOf(1, { creation: second }), confirmOf(1), confirmOf(2)], tables);
      const together = yield* run(itemByItem);
      const apart = yield* run(withoutReadAhead());
      expect(outcomesOf(together.value)).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
      expect(together.value).toEqual(apart.value);
      expect(rowsOf(together.tables)).toEqual(rowsOf(apart.tables));
      const [ahead, ...others] = readsOf(together.statements, 'catalog_source_correlations');
      expect(others).toEqual([]);
      expect(ahead?.sql).toMatch(/order by "[^ ]+"\."recorded_at" asc, "[^ ]+"\."record_id" asc$/u);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('answers sixteen repeated creations from two statements, and every other one as it would alone', () =>
    Effect.gen(function* creations() {
      const first = yield* create(
        indexes.map((index) => creationOf(index)),
        {},
      )(itemByItem);
      const stored = Object.fromEntries(first.tables);
      const again = create(
        indexes.map((index) => creationOf(index)),
        stored,
      );
      const together = yield* again(itemByItem);
      const apart = yield* again(withoutReadAhead());
      expect(together.value).toEqual(apart.value);
      expect(rowsOf(together.tables)).toEqual(rowsOf(apart.tables));
      expect(together.tables.get('products')).toHaveLength(CARDS);
      expect(readsOf(together.statements, 'catalog_source_correlations')).toHaveLength(1);
      expect(readsOf(together.statements, 'catalog_result_snapshots')).toHaveLength(1);
      expect(readsOf(apart.statements, 'catalog_result_snapshots')).toHaveLength(CARDS);

      const records = stored['catalog_source_correlations'] ?? [];
      const lost = records.find((row) => row['record_id'] === 'product:3')?.['action_invocation_id'];
      const moved = creationOf(5);
      const mixed = create(
        [
          creationOf(1),
          creationOf(1),
          creationOf(2),
          creationOf(3),
          // A new text asks for the same Product; another mapping of the record does not.
          creationOf(4, 'Another text'),
          { ...moved, sourceCorrelation: { ...moved.sourceCorrelation, mappingRevision: 'v2' } },
        ],
        {
          ...stored,
          catalog_result_snapshots: (stored['catalog_result_snapshots'] ?? []).filter(
            (row) => row['action_invocation_id'] !== lost,
          ),
          catalog_source_correlations: records.map((row) =>
            row['record_id'] === 'product:2' ? { ...row, acting_principal_id: otherPrincipal } : row,
          ),
        },
      );
      const mixedTogether = yield* mixed(itemByItem);
      const mixedApart = yield* mixed(withoutReadAhead());
      expect(mixedTogether.value).toEqual(mixedApart.value);
      expect(outcomesOf(mixedTogether.value)).toEqual([
        'COMPLETED',
        'COMPLETED',
        'REFUSED',
        'UNAVAILABLE',
        'COMPLETED',
        'REFUSED',
      ]);
      expect(rowsOf(mixedTogether.tables)).toEqual(rowsOf(mixedApart.tables));
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('sends no more round trips than each item alone, however few they are, and survives a failed read', () =>
    Effect.gen(function* roundTrips() {
      const drafts = yield* cardsOf('DRAFT');
      const { product_variant_axis_events: axes } = yield* cardsOf('READY');
      const axed = { ...drafts, product_variant_axis_events: axes };
      for (const [count, axesSaved, confirmSaved] of [
        [1, 0, 0],
        [2, 0, 2],
        [3, 1, 4],
        [4, 2, 6],
        [16, 14, 30],
      ] as const) {
        const some = indexes.slice(0, count);
        for (const { saved, steps, tables } of [
          { saved: axesSaved, steps: some.map((index) => axesOf(index)), tables: drafts },
          { saved: confirmSaved, steps: some.map((index) => confirmOf(index)), tables: axed },
        ]) {
          const together = yield* callOf(steps, tables, 'together');
          const alone = yield* callOf(steps, tables, 'apart');
          expect(outcomesOf(together.value)).toEqual(some.map(() => 'COMPLETED'));
          expect(rowsOf(together.tables)).toEqual(rowsOf(alone.tables));
          expect(alone.sent - together.sent).toBe(saved);
        }
      }
      const three = indexes.slice(0, 3).map((index) => confirmOf(index));
      const alone = yield* callOf(three, axed, 'apart');
      const failed = yield* callOf(three, axed, 'failed');
      expect(failed.value).toEqual(alone.value);
      expect(rowsOf(failed.tables)).toEqual(rowsOf(alone.tables));
      expect(locksOf(failed.statements)).toEqual(locksOf(alone.statements));
      // A failed read costs itself, its savepoint and the rollback.
      expect(failed.sent - alone.sent).toBe(3);
      // The card without a record asks for it alone, and is the only one refused.
      const without = {
        ...axed,
        catalog_source_correlations: axed.catalog_source_correlations.filter((row) => row['record_id'] !== 'product:2'),
      };
      const lost = yield* callOf(three, without, 'together');
      const lostAlone = yield* callOf(three, without, 'apart');
      expect(outcomesOf(lost.value)).toEqual(['COMPLETED', 'REFUSED', 'COMPLETED']);
      expect(lost.value).toEqual(lostAlone.value);
      expect(rowsOf(lost.tables)).toEqual(rowsOf(lostAlone.tables));
      expect(locksOf(lost.statements)).toEqual(locksOf(lostAlone.statements));
      expect(lostAlone.sent - lost.sent).toBe(2);
    }).pipe(withStandInDatabaseClock),
  );
});
