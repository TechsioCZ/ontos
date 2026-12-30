import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, eq, inArray } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import {
  InventorySourceAssertionIdSchema,
  InventorySourceOrderingEvidenceSchema,
} from '../../shared/domain/inventory-source-assertion.ts';
import type { InventorySourceAssertion } from '../../shared/domain/inventory-source-assertion.ts';
import { compareInventorySourceOrdering } from '../../shared/domain/inventory-source-ordering.ts';
import { StockPositionRefSchema } from '../../shared/resources/stock-position.ts';
import type { StockPositionRef } from '../../shared/resources/stock-position.ts';
import { inventoryBackendConfigurations } from './inventory-backend-configuration-table.ts';
import { inventorySourceAssertionPersistenceForScope } from './inventory-source-assertion-repository.ts';
import { inventorySourceImportLedger } from './inventory-source-import-ledger-table.ts';
import { inventoryStockPositions } from './stock-position-table.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const LedgerHeadSchema = Schema.Struct({
  assertionId: InventorySourceAssertionIdSchema,
  orderingEvidence: InventorySourceOrderingEvidenceSchema,
  positionId: StockPositionRefSchema.fields.resourceId,
});

/**
 * The latest accepted ON_HAND Source Assertion of each Position from the backend its owner configuration selects, by
 * Position id; a Position without one is absent. Three statements, however many Positions are asked for. The source's
 * own ordering evidence decides which is latest, from the ledger columns its scope trigger holds equal to the proposal.
 */
export const readLatestSourceAssertions = Effect.fn('SourceOnHandEvidence.readLatestSourceAssertions')(
  function* readLatestAcceptedAssertions(
    transaction: ScopedTransaction,
    scope: Pick<OperationalScope, 'tenantId'>,
    positionRefs: readonly StockPositionRef[],
  ) {
    if (positionRefs.length === 0) {
      return new Map<string, InventorySourceAssertion>();
    }
    const accepted = yield* transaction
      .select({
        assertionId: inventorySourceImportLedger.assertionId,
        orderingEvidenceKind: inventorySourceImportLedger.orderingEvidenceKind,
        orderingEvidenceValue: inventorySourceImportLedger.orderingEvidenceValue,
        positionId: inventorySourceImportLedger.positionId,
      })
      .from(inventorySourceImportLedger)
      .innerJoin(
        inventoryStockPositions,
        and(
          eq(inventoryStockPositions.tenantId, inventorySourceImportLedger.tenantId),
          eq(inventoryStockPositions.stockPositionId, inventorySourceImportLedger.positionId),
        ),
      )
      .innerJoin(
        inventoryBackendConfigurations,
        and(
          eq(inventoryBackendConfigurations.tenantId, inventoryStockPositions.tenantId),
          eq(inventoryBackendConfigurations.configurationId, inventoryStockPositions.ownerConfigurationId),
        ),
      )
      .where(
        and(
          eq(inventorySourceImportLedger.tenantId, scope.tenantId),
          inArray(
            inventorySourceImportLedger.positionId,
            positionRefs.map(({ resourceId }) => resourceId),
          ),
          eq(inventorySourceImportLedger.status, 'ACCEPTED'),
          eq(inventorySourceImportLedger.customerConfigurationId, inventoryStockPositions.customerConfigurationId),
          eq(inventorySourceImportLedger.issuerBackendKind, inventoryBackendConfigurations.backendKind),
          eq(inventorySourceImportLedger.issuerBackendId, inventoryBackendConfigurations.backendId),
          eq(inventorySourceImportLedger.factMeaning, 'ABSOLUTE_PHYSICAL_ON_HAND'),
        ),
      );
    const candidates = yield* Schema.decodeUnknownEffect(Schema.Array(LedgerHeadSchema))(
      accepted.map(({ assertionId, orderingEvidenceKind, orderingEvidenceValue, positionId }) => ({
        assertionId,
        orderingEvidence:
          orderingEvidenceKind === 'SOURCE_REVISION'
            ? { _tag: orderingEvidenceKind, revision: orderingEvidenceValue }
            : { _tag: orderingEvidenceKind, key: orderingEvidenceValue },
        positionId,
      })),
    );
    const latest = new Map<string, typeof LedgerHeadSchema.Type>();
    for (const candidate of candidates) {
      const head = latest.get(candidate.positionId);
      if (
        head === undefined ||
        compareInventorySourceOrdering(candidate.orderingEvidence, head.orderingEvidence) === 'NEWER'
      ) {
        latest.set(candidate.positionId, candidate);
      }
    }
    const assertions = yield* inventorySourceAssertionPersistenceForScope(transaction, scope).findByIds(
      [...latest.values()].map(({ assertionId }) => assertionId),
    );
    const latestByPosition = new Map<string, InventorySourceAssertion>();
    for (const { assertionId, positionId } of latest.values()) {
      const assertion = assertions.get(assertionId);
      if (assertion === undefined) {
        return yield* Effect.fail(`Accepted source assertion ${assertionId} was not found`);
      }
      latestByPosition.set(positionId, assertion);
    }
    return latestByPosition;
  },
);
