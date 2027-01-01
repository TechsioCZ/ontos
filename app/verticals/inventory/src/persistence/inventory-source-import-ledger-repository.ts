import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, eq, or, sql } from 'drizzle-orm';
import { Effect, Match, Option, Schema } from 'effect';

import {
  InventorySourceImportLedgerEntrySchema,
  InventorySourceImportUnavailable,
  UNCHANGED_QUANTITY_DUPLICATE_REASON,
} from '../../shared/domain/inventory-source-import-outcome.ts';
import type {
  InventorySourceImportLedgerEntry,
  InventorySourceImportLedgerPersistence,
} from '../../shared/domain/inventory-source-import-outcome.ts';
import type { InventorySourceAssertionProposal } from '../../shared/domain/inventory-source-assertion.ts';
import { inventoryStockPositions } from './stock-position-table.ts';
import { inventorySourceImportLedger } from './inventory-source-import-ledger-table.ts';
import { inventorySourceAssertions } from './inventory-source-assertion-table.ts';
import { hydrateInventorySourceAssertions } from './inventory-source-assertion-repository.ts';
import {
  inventorySourceAssertionsClaimSameIdentityOrRevision,
  inventorySourceAssertionsHaveSameMaterialContent,
} from '../../shared/domain/inventory-source-ordering.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const unavailable = (cause?: unknown) => {
  const failure = new InventorySourceImportUnavailable({
    code: 'inventory_source_import_unavailable',
    reason: 'Inventory Source Import persistence is temporarily unavailable',
    retryable: true,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const orderingValue = (proposal: InventorySourceAssertionProposal) =>
  Match.value(proposal.orderingEvidence).pipe(
    Match.tag('SOURCE_REVISION', ({ revision }) => revision),
    Match.tag('OWNER_ORDER_KEY', ({ key }) => key),
    Match.exhaustive,
  );

const rowValues = (entry: InventorySourceImportLedgerEntry) => ({
  actionInvocationId: entry.actionInvocationId,
  assertionId: entry.proposal.assertionId,
  customerConfigurationId: entry.proposal.customerConfigurationId,
  factMeaning: entry.proposal.factMeaning,
  issuerBackendId: entry.proposal.issuer.backendId,
  issuerBackendKind: entry.proposal.issuer.backendKind,
  itemIndex: entry.itemIndex,
  orderingEvidenceKind: entry.proposal.orderingEvidence._tag,
  orderingEvidenceValue: orderingValue(entry.proposal),
  outcomeJson: entry.outcome,
  positionId: entry.proposal.positionRef.resourceId,
  proposalJson: entry.proposal,
  sourceReference: entry.proposal.sourceReference,
  status: entry.outcome.status,
  tenantId: entry.proposal.positionRef.tenantId,
});

/** The columns an entry is decoded from; the others only repeat its evidence for keys and indexes. */
const entryColumns = {
  actionInvocationId: inventorySourceImportLedger.actionInvocationId,
  itemIndex: inventorySourceImportLedger.itemIndex,
  outcomeJson: inventorySourceImportLedger.outcomeJson,
  proposalJson: inventorySourceImportLedger.proposalJson,
};

const decodeEntry = (row: Pick<typeof inventorySourceImportLedger.$inferSelect, keyof typeof entryColumns>) =>
  Schema.decodeEffect(InventorySourceImportLedgerEntrySchema)({
    actionInvocationId: row.actionInvocationId,
    itemIndex: row.itemIndex,
    outcome: row.outcomeJson,
    proposal: row.proposalJson,
  }).pipe(Effect.mapError(unavailable));

export const inventorySourceImportLedgerPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: Pick<OperationalScope, 'tenantId'>,
): InventorySourceImportLedgerPersistence => {
  const findByInvocationItem: InventorySourceImportLedgerPersistence['findByInvocationItem'] = Effect.fn(
    'InventorySourceImportLedger.findByInvocationItem',
  )(function* findByInvocationItem(actionInvocationId, itemIndex) {
    const [row] = yield* transaction
      .select(entryColumns)
      .from(inventorySourceImportLedger)
      .where(
        and(
          eq(inventorySourceImportLedger.tenantId, scope.tenantId),
          eq(inventorySourceImportLedger.actionInvocationId, actionInvocationId),
          eq(inventorySourceImportLedger.itemIndex, itemIndex),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    return row === undefined ? Option.none() : Option.some(yield* decodeEntry(row));
  });

  const lockAndReadSettledHistory: InventorySourceImportLedgerPersistence['lockAndReadSettledHistory'] = Effect.fn(
    'InventorySourceImportLedger.lockAndReadSettledHistory',
  )(function* lockAndReadSettledHistory(proposal) {
    if (proposal.positionRef.tenantId !== scope.tenantId) {
      return [];
    }
    yield* transaction
      .select({ positionId: inventoryStockPositions.stockPositionId })
      .from(inventoryStockPositions)
      .where(
        and(
          eq(inventoryStockPositions.tenantId, scope.tenantId),
          eq(inventoryStockPositions.stockPositionId, proposal.positionRef.resourceId),
        ),
      )
      .for('update')
      .pipe(Effect.mapError(unavailable));
    const rows = yield* transaction
      .select(entryColumns)
      .from(inventorySourceImportLedger)
      .where(
        and(
          eq(inventorySourceImportLedger.tenantId, scope.tenantId),
          eq(inventorySourceImportLedger.customerConfigurationId, proposal.customerConfigurationId),
          eq(inventorySourceImportLedger.issuerBackendKind, proposal.issuer.backendKind),
          eq(inventorySourceImportLedger.issuerBackendId, proposal.issuer.backendId),
          eq(inventorySourceImportLedger.factMeaning, proposal.factMeaning),
          eq(inventorySourceImportLedger.positionId, proposal.positionRef.resourceId),
          or(
            eq(inventorySourceImportLedger.status, 'ACCEPTED'),
            and(
              eq(inventorySourceImportLedger.status, 'DUPLICATE'),
              sql`${inventorySourceImportLedger.outcomeJson}->>'reason' = ${UNCHANGED_QUANTITY_DUPLICATE_REASON}`,
            ),
          ),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    // oxlint-disable-next-line unicorn/no-array-method-this-argument -- Effect.forEach's curried overload takes concurrency options, not Array#forEach thisArg; expires: 2027-03-31.
    return yield* Effect.forEach((row: (typeof rows)[number]) => decodeEntry(row), { concurrency: 1 })(rows);
  });

  const readUnresolvedHistory: InventorySourceImportLedgerPersistence['readUnresolvedHistory'] = Effect.fn(
    'InventorySourceImportLedger.readUnresolvedHistory',
  )(function* readUnresolvedHistory(proposal) {
    if (proposal.positionRef.tenantId !== scope.tenantId) {
      return [];
    }
    const rows = yield* transaction
      .select(entryColumns)
      .from(inventorySourceImportLedger)
      .where(
        and(
          eq(inventorySourceImportLedger.tenantId, scope.tenantId),
          eq(inventorySourceImportLedger.customerConfigurationId, proposal.customerConfigurationId),
          eq(inventorySourceImportLedger.issuerBackendKind, proposal.issuer.backendKind),
          eq(inventorySourceImportLedger.issuerBackendId, proposal.issuer.backendId),
          eq(inventorySourceImportLedger.factMeaning, proposal.factMeaning),
          eq(inventorySourceImportLedger.positionId, proposal.positionRef.resourceId),
          eq(inventorySourceImportLedger.status, 'INDETERMINATE'),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    return yield* Effect.all(rows.map(decodeEntry), { concurrency: 1 });
  });

  const findPersistedSourceHistory: InventorySourceImportLedgerPersistence['findPersistedSourceHistory'] = Effect.fn(
    'InventorySourceImportLedger.findPersistedSourceHistory',
  )(function* findPersistedSourceHistory(proposal) {
    if (proposal.positionRef.tenantId !== scope.tenantId) {
      return [];
    }
    const rows = yield* transaction
      .select({
        assertionId: inventorySourceAssertions.assertionId,
        assertionJson: inventorySourceAssertions.assertionJson,
        entry: entryColumns,
      })
      .from(inventorySourceImportLedger)
      .innerJoin(
        inventorySourceAssertions,
        and(
          eq(inventorySourceAssertions.tenantId, inventorySourceImportLedger.tenantId),
          eq(inventorySourceAssertions.assertionId, inventorySourceImportLedger.assertionId),
        ),
      )
      .where(
        and(
          eq(inventorySourceImportLedger.tenantId, scope.tenantId),
          eq(inventorySourceImportLedger.status, 'INDETERMINATE'),
          or(
            eq(inventorySourceImportLedger.assertionId, proposal.assertionId),
            and(
              eq(inventorySourceImportLedger.customerConfigurationId, proposal.customerConfigurationId),
              eq(inventorySourceImportLedger.issuerBackendKind, proposal.issuer.backendKind),
              eq(inventorySourceImportLedger.issuerBackendId, proposal.issuer.backendId),
              eq(inventorySourceImportLedger.factMeaning, proposal.factMeaning),
              eq(inventorySourceImportLedger.positionId, proposal.positionRef.resourceId),
            ),
          ),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    const decoded = yield* Effect.forEach(
      rows,
      ({ assertionId, assertionJson, entry: row }) =>
        decodeEntry(row).pipe(Effect.map((entry) => ({ assertionId, assertionJson, entry }))),
      { concurrency: 1 },
    );
    const claimed = decoded.filter(({ entry }) =>
      inventorySourceAssertionsClaimSameIdentityOrRevision(proposal, entry.proposal),
    );
    const [first] = claimed;
    if (first === undefined) {
      return [];
    }
    const stored = yield* hydrateInventorySourceAssertions(
      transaction,
      scope,
      claimed,
      first.entry.proposal.assertionId,
    ).pipe(Effect.mapError(unavailable));
    const entries: InventorySourceImportLedgerEntry[] = [];
    for (const { assertionId, entry } of claimed) {
      const assertion = stored.get(assertionId);
      if (
        entry.proposal.assertionId !== assertionId ||
        entry.outcome.assertionId !== assertionId ||
        assertion === undefined ||
        !inventorySourceAssertionsHaveSameMaterialContent(assertion, entry.proposal)
      ) {
        return yield* unavailable();
      }
      entries.push(entry);
    }
    return entries;
  });

  const append: InventorySourceImportLedgerPersistence['append'] = Effect.fn('InventorySourceImportLedger.append')(
    function* append(entry, authorizationTarget) {
      if (
        entry.proposal.positionRef.tenantId !== scope.tenantId ||
        !Schema.is(InventorySourceImportLedgerEntrySchema)(entry)
      ) {
        return yield* unavailable();
      }
      const [inserted] = yield* transaction
        .insert(inventorySourceImportLedger)
        .values({
          ...rowValues(entry),
          supersededPositionId:
            authorizationTarget?.resourceId === entry.proposal.positionRef.resourceId
              ? null
              : (authorizationTarget?.resourceId ?? null),
        })
        .returning(entryColumns)
        .pipe(Effect.mapError(unavailable));
      if (inserted === undefined) {
        return yield* unavailable();
      }
      return yield* decodeEntry(inserted);
    },
  );

  return Object.freeze({
    append,
    findByInvocationItem,
    findPersistedSourceHistory,
    lockAndReadSettledHistory,
    readUnresolvedHistory,
  });
};
