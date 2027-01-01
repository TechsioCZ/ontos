import { getTableConfig } from 'drizzle-orm/pg-core';
import { Effect, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';

import {
  InventorySourceImportLedgerEntrySchema,
  InventorySourceImportUnavailable,
} from '../../shared/domain/inventory-source-import-outcome.ts';
import {
  InventorySourceAssertionProposalSchema,
  InventorySourceAssertionSchema,
} from '../../shared/domain/inventory-source-assertion.ts';
import { inventorySourceImportLedgerPersistenceForScope } from '../../src/persistence/inventory-source-import-ledger-repository.ts';
import {
  inventorySourceImportLedger,
  inventorySourceImportLedgerVerifierContract,
} from '../../src/persistence/inventory-source-import-ledger-table.ts';
import { inventoryStockPositions } from '../../src/persistence/stock-position-table.ts';
import {
  inventorySourceAssertions,
  inventorySourceAssertionCoverage,
} from '../../src/persistence/inventory-source-assertion-table.ts';
import { ledgerScope, ledgerTenantId as tenantId, recordStatements } from '../support/statement-ledger.ts';
import type { LedgerRow, LedgerTables } from '../support/statement-ledger.ts';

const actionInvocationId = '22222222-2222-4222-8222-222222222222';
const assertionId = '33333333-3333-4333-8333-333333333333';
const proposal = Schema.decodeUnknownSync(InventorySourceAssertionProposalSchema)({
  assertionId,
  businessObservedAt: '2026-09-24T10:00:00.000Z',
  coverage: [],
  customerConfigurationId: 'customer-configuration:primary',
  factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
  issuer: { backendId: 'erp-a', backendKind: 'external_business_system' },
  itemExternalKey: {
    customerConfigurationId: 'customer-configuration:primary',
    externalScope: 'warehouse:prague',
    externalValue: 'ITEM-123',
    identifierKind: 'ITEM',
    issuer: { backendId: 'erp-a', backendKind: 'external_business_system' },
    namespace: 'inventory',
    tenantId,
  },
  locationExternalKey: {
    customerConfigurationId: 'customer-configuration:primary',
    externalScope: 'warehouse:prague',
    externalValue: 'LOC-123',
    identifierKind: 'LOCATION',
    issuer: { backendId: 'erp-a', backendKind: 'external_business_system' },
    namespace: 'inventory',
    tenantId,
  },
  orderingEvidence: { _tag: 'SOURCE_REVISION', revision: '42' },
  ownerEvidenceRef: 'erp-a:snapshot:42',
  positionRef: {
    moduleId: 'commerce.inventory',
    resourceId: '44444444-4444-4444-8444-444444444444',
    resourceType: 'commerce.inventory.stock-position',
    tenantId,
  },
  quantity: {
    amount: '8',
    unitRef: {
      moduleId: 'commerce.catalog',
      resourceId: '55555555-5555-4555-8555-555555555555',
      resourceType: 'commerce.catalog.product-unit',
      tenantId,
    },
  },
  receivedAt: '2026-09-24T12:00:00.000Z',
  sourceReference: 'erp-a:warehouse:prague:snapshot:42',
});
const outcome = { assertionId, postEffectOnHand: proposal.quantity, status: 'ACCEPTED' as const };
const entry = Schema.decodeUnknownSync(InventorySourceImportLedgerEntrySchema)({
  actionInvocationId,
  itemIndex: 0,
  outcome,
  proposal,
});
const row = {
  actionInvocationId,
  assertionId,
  customerConfigurationId: proposal.customerConfigurationId,
  factMeaning: proposal.factMeaning,
  issuerBackendId: proposal.issuer.backendId,
  issuerBackendKind: proposal.issuer.backendKind,
  itemIndex: 0,
  orderingEvidenceKind: proposal.orderingEvidence._tag,
  orderingEvidenceValue: '42',
  outcomeJson: outcome,
  positionId: proposal.positionRef.resourceId,
  proposalJson: proposal,
  recordedAt: new Date('2026-09-24T12:00:00.000Z'),
  sourceReference: proposal.sourceReference,
  status: outcome.status,
  tenantId,
};

const assertionOf = (source: typeof proposal) =>
  Schema.decodeUnknownEffect(InventorySourceAssertionSchema)({
    ...source,
    authorityConfiguration: {
      configurationId: '77777777-7777-4777-8777-777777777777',
      customerConfigurationId: source.customerConfigurationId,
      revision: 1,
      selectedAt: '2026-09-24T09:00:00.000Z',
      selection: {
        backend: 'external_business_system',
        backendId: 'erp-a',
        exactReservationCapability: 'SUPPORTED',
        stockCorrectionCapability: 'UNSUPPORTED',
      },
      tenantId,
    },
    issuerAuthority: 'SELECTED_BACKEND',
    itemCorrelationRef: {
      moduleId: 'commerce.inventory',
      resourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      resourceType: 'commerce.inventory.external-stock-correlation',
      tenantId,
    },
    locationCorrelationRef: {
      moduleId: 'commerce.inventory',
      resourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      resourceType: 'commerce.inventory.external-stock-correlation',
      tenantId,
    },
    stockItemRef: {
      moduleId: 'commerce.inventory',
      resourceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      resourceType: 'commerce.inventory.stock-item',
      tenantId,
    },
    stockLocationRef: {
      moduleId: 'commerce.inventory',
      resourceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      resourceType: 'commerce.inventory.stock-location',
      tenantId,
    },
  });

const json = Schema.decodeUnknownSync(Schema.Json);
const unresolved = Effect.fn('LedgerTest.unresolved')(function* unresolved(
  itemIndex: number,
  customerConfigurationId = proposal.customerConfigurationId,
  revision = '42',
) {
  const id = `33333333-3333-4333-8333-${String(101 + itemIndex).padStart(12, '0')}`;
  const source = yield* Schema.decodeUnknownEffect(InventorySourceAssertionProposalSchema)({
    ...proposal,
    assertionId: id,
    coverage: [
      {
        assertionId: id,
        effectId: '66666666-6666-4666-8666-666666666666',
        ownerEvidenceRef: `observation:${itemIndex}`,
        relation: 'UNKNOWN',
      },
    ],
    customerConfigurationId,
    itemExternalKey: { ...proposal.itemExternalKey, customerConfigurationId },
    locationExternalKey: { ...proposal.locationExternalKey, customerConfigurationId },
    orderingEvidence: { _tag: 'SOURCE_REVISION', revision },
    sourceReference: `erp-a:warehouse:prague:snapshot:${revision}`,
  });
  const decision = yield* Schema.decodeUnknownEffect(InventorySourceImportLedgerEntrySchema)({
    actionInvocationId,
    itemIndex,
    outcome: {
      assertionId: id,
      reason: 'MATERIAL_EFFECT_COVERAGE_UNKNOWN',
      reconciliationRequired: true,
      status: 'INDETERMINATE',
    },
    proposal: source,
  });
  const assertion = yield* assertionOf(source);
  return {
    assertion: { assertion_id: id, assertion_json: json(assertion), tenant_id: tenantId },
    coverage: source.coverage.map((item) => ({
      assertion_id: id,
      effect_id: item.effectId,
      owner_evidence_ref: item.ownerEvidenceRef,
      relation: item.relation,
      tenant_id: tenantId,
    })),
    decision,
    ledger: {
      action_invocation_id: actionInvocationId,
      assertion_id: id,
      customer_configuration_id: customerConfigurationId,
      fact_meaning: source.factMeaning,
      issuer_backend_id: source.issuer.backendId,
      issuer_backend_kind: source.issuer.backendKind,
      item_index: itemIndex,
      ordering_evidence_kind: source.orderingEvidence._tag,
      ordering_evidence_value: revision,
      outcome_json: json(decision.outcome),
      position_id: source.positionRef.resourceId,
      proposal_json: json(source),
      recorded_at: source.receivedAt,
      source_reference: source.sourceReference,
      status: decision.outcome.status,
      tenant_id: tenantId,
    },
  };
});

const readHistory = (tables: LedgerTables) =>
  recordStatements(tables, (transaction) =>
    inventorySourceImportLedgerPersistenceForScope(transaction, ledgerScope).findPersistedSourceHistory(proposal),
  );

/* oxlint-disable sonarjs/no-nested-functions -- Query-chain fakes exercise the public scoped repository seam; expires: 2027-03-31. */
describe('Inventory source import ledger', () => {
  it('declares durable accepted-identity uniqueness, Position scope, RLS, and immutable exact-scope verification', () => {
    const config = getTableConfig(inventorySourceImportLedger);

    expect(config.indexes.map(({ config: index }) => index.name)).toEqual(
      expect.arrayContaining([
        'inventory_source_import_accepted_assertion_uk',
        'inventory_source_import_accepted_source_identity_uk',
        'inventory_source_import_accepted_revision_uk',
        'inventory_source_import_ledger_stream_idx',
      ]),
    );
    expect(config.foreignKeys.map((foreignKey) => foreignKey.getName())).toContain(
      'inventory_source_import_ledger_position_fk',
    );
    expect(config.policies.map((policy) => policy.for)).toEqual(['select', 'insert', 'update', 'delete']);
    expect(inventorySourceImportLedgerVerifierContract).toMatchObject({
      acceptedAssertionForeignKey: 'inventory_source_import_ledger_accepted_assertion_fk',
      immutableTriggerName: 'inventory_source_import_ledger_immutable_trg',
      scopeTriggerName: 'inventory_source_import_ledger_exact_scope_trg',
    });
  });

  it.effect('locks the exact Stock Position before reading accepted source history', () =>
    Effect.gen(function* lockStream() {
      type SelectedTable =
        | typeof inventorySourceImportLedger
        | typeof inventoryStockPositions
        | typeof inventorySourceAssertions
        | typeof inventorySourceAssertionCoverage;
      const selectedTables: SelectedTable[] = [];
      const lockedTables: SelectedTable[] = [];
      const joinedTables: SelectedTable[] = [];
      const uncertain = {
        ...entry,
        outcome: {
          assertionId,
          reason: 'MATERIAL_EFFECT_COVERAGE_UNKNOWN',
          reconciliationRequired: true as const,
          status: 'INDETERMINATE' as const,
        },
      };
      const uncertainRow = { ...row, outcomeJson: uncertain.outcome, status: 'INDETERMINATE' };
      const assertion = yield* assertionOf(proposal);
      const queuedRows: unknown[][] = [
        [{ positionId: proposal.positionRef.resourceId }],
        [row],
        [{ assertionId, assertionJson: assertion, entry: uncertainRow }],
        [],
      ];
      const transaction = {
        select: () => ({
          from: (table: SelectedTable) => {
            selectedTables.push(table);
            const effect = Effect.succeed(queuedRows.shift() ?? []);
            const result = Object.assign(effect, { limit: () => effect });
            return {
              innerJoin: (joined: SelectedTable) => {
                joinedTables.push(joined);
                return { where: () => result };
              },
              where: () =>
                table === inventoryStockPositions
                  ? {
                      for: () => {
                        lockedTables.push(table);
                        return result;
                      },
                    }
                  : result,
            };
          },
        }),
      };
      // @ts-expect-error Mock implements only the exercised query chains.
      const persistence = inventorySourceImportLedgerPersistenceForScope(transaction, { tenantId });

      const history = yield* persistence.lockAndReadSettledHistory(proposal);

      expect(history).toEqual([entry]);
      expect(selectedTables).toEqual([inventoryStockPositions, inventorySourceImportLedger]);
      expect(lockedTables).toEqual([inventoryStockPositions]);
      const persisted = yield* persistence.findPersistedSourceHistory(proposal);
      expect(persisted).toEqual([uncertain]);
      expect(selectedTables.slice(2)).toEqual([inventorySourceImportLedger, inventorySourceAssertionCoverage]);
      expect(joinedTables).toEqual([inventorySourceAssertions]);
      const queryCount = selectedTables.length;
      expect(
        yield* persistence.findPersistedSourceHistory({
          ...proposal,
          positionRef: { ...proposal.positionRef, tenantId: '99999999-9999-4999-8999-999999999999' },
        }),
      ).toEqual([]);
      expect(selectedTables).toHaveLength(queryCount);
      queuedRows.push(
        [
          {
            assertionId,
            assertionJson: { ...assertion, quantity: { ...assertion.quantity, amount: '999' } },
            entry: uncertainRow,
          },
        ],
        [],
      );
      const invalid = yield* persistence.findPersistedSourceHistory(proposal).pipe(Effect.flip);
      expect(Schema.is(InventorySourceImportUnavailable)(invalid)).toBe(true);
    }),
  );

  it.effect('hydrates eight claimed ledger rows in two statements, preserving repeats and order', () =>
    Effect.gen(function* persistedHistory() {
      const claimed = yield* Effect.forEach([3, 0, 7, 1, 6, 2, 5], (index) => unresolved(index), { concurrency: 1 });
      const [first] = claimed;
      assert.isDefined(first);
      const other = yield* unresolved(8, 'customer-configuration:other');
      const missing = yield* unresolved(9);
      const earlier = yield* unresolved(10, proposal.customerConfigurationId, '41');
      const foreign = '99999999-9999-4999-8999-999999999999';
      const { statements, value } = yield* readHistory({
        source_assertion_coverage: claimed.flatMap(({ coverage }) => coverage).toReversed(),
        source_assertions: [
          { ...first.assertion, assertion_json: null, tenant_id: foreign },
          { ...other.assertion, assertion_json: null },
          { ...earlier.assertion, assertion_json: null },
          ...claimed.map(({ assertion }) => assertion).toReversed(),
        ],
        source_import_ledger: [
          { ...first.ledger, tenant_id: foreign },
          other.ledger,
          earlier.ledger,
          missing.ledger,
          ...claimed.map(({ ledger }) => ledger),
          { ...first.ledger, item_index: 4 },
        ],
      });
      expect(value).toEqual([...claimed.map(({ decision }) => decision), { ...first.decision, itemIndex: 4 }]);
      // Previously one join and two reads per claimed ledger row (17). Only distinct claimed ids need coverage.
      expect(statements.map(({ table }) => table)).toEqual(['source_import_ledger', 'source_assertion_coverage']);
      expect(statements[1]?.params).toEqual([tenantId, ...claimed.map(({ assertion }) => assertion.assertion_id)]);
    }),
  );

  it.effect('fails closed on malformed or mismatched assertion JSON and missing or changed coverage', () =>
    Effect.gen(function* corruptHistory() {
      const { assertion, coverage, decision, ledger } = yield* unresolved(0);
      const [proof] = coverage;
      assert.isDefined(proof);
      const wrongIdentity = yield* assertionOf({
        ...decision.proposal,
        assertionId: proposal.assertionId,
        coverage: decision.proposal.coverage.map((item) => ({ ...item, assertionId: proposal.assertionId })),
      });
      for (const tables of [
        { source_assertion_coverage: coverage, source_assertions: [{ ...assertion, assertion_json: null }] },
        {
          source_assertion_coverage: coverage,
          source_assertions: [{ ...assertion, assertion_json: json(wrongIdentity) }],
        },
        { source_assertion_coverage: [], source_assertions: [assertion] },
        { source_assertion_coverage: [{ ...proof, relation: 'EXCLUDES' }], source_assertions: [assertion] },
        {
          source_assertion_coverage: [{ ...proof, tenant_id: '99999999-9999-4999-8999-999999999999' }],
          source_assertions: [assertion],
        },
      ]) {
        const failure = yield* Effect.flip(readHistory({ ...tables, source_import_ledger: [ledger] }));
        expect(Schema.is(InventorySourceImportUnavailable)(failure)).toBe(true);
      }
      const absent = yield* readHistory({ source_import_ledger: [ledger] });
      expect(absent.value).toEqual([]);
      expect(absent.statements).toHaveLength(1);
    }),
  );

  it.effect('reads every settled observation in one statement, and fails closed when any of them is corrupt', () =>
    Effect.gen(function* settledEvidence() {
      const settledLedger = ({ ledger }: Effect.Success<ReturnType<typeof unresolved>>) => ({
        ...ledger,
        outcome_json: json({
          assertionId: ledger.assertion_id,
          postEffectOnHand: proposal.quantity,
          status: 'ACCEPTED',
        }),
        status: 'ACCEPTED',
      });
      const older = settledLedger(yield* unresolved(0, proposal.customerConfigurationId, '40'));
      const newest = settledLedger(yield* unresolved(1, proposal.customerConfigurationId, '41'));
      const readSettled = (ledger: readonly LedgerRow[]) =>
        recordStatements({ source_import_ledger: ledger }, (transaction) =>
          inventorySourceImportLedgerPersistenceForScope(transaction, ledgerScope).lockAndReadSettledHistory(proposal),
        );

      const { statements, value } = yield* readSettled([older, newest]);
      expect(value.map((item) => item.proposal.assertionId)).toEqual([older.assertion_id, newest.assertion_id]);
      expect(statements.map(({ table }) => table)).toEqual(['stock_positions', 'source_import_ledger']);
      // Before: all 17 columns of every row, 13 of them unused.
      expect(statements[1]?.sql.split(' from ')[0]?.split(', ')).toHaveLength(4);

      for (const corrupt of [{ outcome_json: null }, { proposal_json: null }, { proposal_json: {} }]) {
        const failure = yield* Effect.flip(readSettled([{ ...older, ...corrupt }, newest]));
        expect(Schema.is(InventorySourceImportUnavailable)(failure)).toBe(true);
      }
    }),
  );

  it.effect('records and returns the exact per-item decision evidence', () =>
    Effect.gen(function* appendDecision() {
      const inserted: (typeof inventorySourceImportLedger)[] = [];
      const transaction = {
        insert: (table: typeof inventorySourceImportLedger) => {
          inserted.push(table);
          return { values: () => ({ returning: () => Effect.succeed([row]) }) };
        },
      };
      // @ts-expect-error Mock implements only the exercised insert chain.
      const persistence = inventorySourceImportLedgerPersistenceForScope(transaction, { tenantId });

      const stored = yield* persistence.append(entry);

      expect(stored).toEqual(entry);
      expect(inserted).toEqual([inventorySourceImportLedger]);
    }),
  );
});
/* oxlint-enable sonarjs/no-nested-functions */
