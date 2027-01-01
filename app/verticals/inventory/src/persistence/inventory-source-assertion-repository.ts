import { findPostgresFailure } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, eq, inArray } from 'drizzle-orm';
import { DateTime, Effect, Match, Option, Schema } from 'effect';

import {
  InventorySourceAssertionIdSchema,
  InventorySourceAssertionRejected,
  InventorySourceAssertionSchema,
  InventorySourceAssertionUnavailable,
} from '../../shared/domain/inventory-source-assertion.ts';
import type {
  InventorySourceAssertion,
  InventorySourceAssertionId,
  InventorySourceAssertionPersistence,
  SourceCoverageEvidence,
} from '../../shared/domain/inventory-source-assertion.ts';
import { inventorySourceAssertionCoverage, inventorySourceAssertions } from './inventory-source-assertion-table.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const unavailable = (assertionId?: InventorySourceAssertionId, cause?: unknown) => {
  const failure =
    assertionId === undefined
      ? new InventorySourceAssertionUnavailable({
          code: 'inventory_source_assertion_unavailable',
          reason: 'Inventory Source Assertion dependency is temporarily unavailable',
          retryable: true,
        })
      : new InventorySourceAssertionUnavailable({
          assertionId,
          code: 'inventory_source_assertion_unavailable',
          reason: 'Inventory Source Assertion dependency is temporarily unavailable',
          retryable: true,
        });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const rejected = (
  assertionId: InventorySourceAssertionId,
  reason: InventorySourceAssertionRejected['reason'],
  cause?: unknown,
) => {
  const failure = new InventorySourceAssertionRejected({
    assertionId,
    code: 'inventory_source_assertion_rejected',
    reason,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const mapWriteError = (assertionId: InventorySourceAssertionId, cause: unknown) => {
  const uniqueViolationSqlState = ['23', '505'].join('');
  const identityConflict = findPostgresFailure(
    cause,
    ({ code, constraint }) =>
      code === uniqueViolationSqlState &&
      [
        'source_assertions_pkey',
        'inventory_source_assertions_tenant_id_uk',
        'inventory_source_assertion_coverage_pk',
      ].includes(constraint ?? ''),
  );
  return Option.isSome(identityConflict)
    ? rejected(assertionId, 'ASSERTION_ID_CONFLICT', cause)
    : unavailable(assertionId, cause);
};

const orderingValue = (assertion: InventorySourceAssertion) =>
  Match.value(assertion.orderingEvidence).pipe(
    Match.tag('SOURCE_REVISION', ({ revision }) => revision),
    Match.tag('OWNER_ORDER_KEY', ({ key }) => key),
    Match.exhaustive,
  );

const assertionValues = (assertion: InventorySourceAssertion) => ({
  assertionId: assertion.assertionId,
  assertionJson: assertion,
  authorityConfigurationId: assertion.authorityConfiguration.configurationId,
  businessObservedAt: DateTime.toDateUtc(DateTime.makeUnsafe(assertion.businessObservedAt)),
  customerConfigurationId: assertion.customerConfigurationId,
  factMeaning: assertion.factMeaning,
  issuerAuthority: assertion.issuerAuthority,
  issuerBackendId: assertion.issuer.backendId,
  issuerBackendKind: assertion.issuer.backendKind,
  itemCorrelationId: assertion.itemCorrelationRef.resourceId,
  locationCorrelationId: assertion.locationCorrelationRef.resourceId,
  orderingEvidenceKind: assertion.orderingEvidence._tag,
  orderingEvidenceValue: orderingValue(assertion),
  ownerEvidenceRef: assertion.ownerEvidenceRef,
  positionId: assertion.positionRef.resourceId,
  quantityAmount: assertion.quantity.amount,
  receivedAt: DateTime.toDateUtc(DateTime.makeUnsafe(assertion.receivedAt)),
  sourceReference: assertion.sourceReference,
  stockItemId: assertion.stockItemRef.resourceId,
  stockLocationId: assertion.stockLocationRef.resourceId,
  tenantId: assertion.positionRef.tenantId,
  unitModuleId: assertion.quantity.unitRef.moduleId,
  unitResourceId: assertion.quantity.unitRef.resourceId,
  unitResourceType: assertion.quantity.unitRef.resourceType,
  unitTenantId: assertion.quantity.unitRef.tenantId,
});

interface InventorySourceAssertionProjection {
  readonly assertionId: string;
  readonly assertionJson: unknown;
}

/** Validate JSON before accessing it, then rebuild coverage in relational order with an exact one-to-one match. */
const decodeStored = Effect.fn('InventorySourceAssertionPersistence.decodeStored')(function* decodeStoredAssertion(
  row: InventorySourceAssertionProjection,
  tenantId: string,
  coverage: readonly (typeof inventorySourceAssertionCoverage.$inferSelect)[],
) {
  const stored = yield* Schema.decodeUnknownEffect(InventorySourceAssertionSchema)(row.assertionJson).pipe(
    Effect.mapError((cause) =>
      unavailable(Schema.is(InventorySourceAssertionIdSchema)(row.assertionId) ? row.assertionId : undefined, cause),
    ),
  );
  if (
    stored.assertionId !== row.assertionId ||
    stored.positionRef.tenantId !== tenantId ||
    stored.coverage.length !== coverage.length
  ) {
    return yield* unavailable(stored.assertionId);
  }
  const remaining = new Map<string, SourceCoverageEvidence>(stored.coverage.map((item) => [item.effectId, item]));
  const verified: SourceCoverageEvidence[] = [];
  for (const evidence of coverage) {
    const item = remaining.get(evidence.effectId);
    if (
      item === undefined ||
      evidence.tenantId !== tenantId ||
      evidence.assertionId !== item.assertionId ||
      evidence.ownerEvidenceRef !== item.ownerEvidenceRef ||
      evidence.relation !== item.relation
    ) {
      return yield* unavailable(stored.assertionId);
    }
    remaining.delete(evidence.effectId);
    verified.push(item);
  }
  return { ...stored, coverage: verified };
});

/**
 * Decodes assertion projections that were already selected with their tenant scope, reading the
 * canonical coverage rows once for the whole set. The caller keeps its own transaction and lock
 * boundaries; this function only adds the set-based coverage read.
 */
export const hydrateInventorySourceAssertions = Effect.fn('InventorySourceAssertionPersistence.hydrate')(
  function* hydrateAssertions(
    transaction: ScopedTransaction,
    scope: Pick<OperationalScope, 'tenantId'>,
    rows: readonly InventorySourceAssertionProjection[],
    failureAssertionId?: InventorySourceAssertionId,
  ) {
    const unique = [...new Map(rows.map((row) => [row.assertionId, row] as const)).values()];
    if (unique.length === 0) {
      return new Map<string, InventorySourceAssertion>();
    }
    const assertionIds = unique.map(({ assertionId }) => assertionId);
    const coverage = yield* transaction
      .select()
      .from(inventorySourceAssertionCoverage)
      .where(
        and(
          eq(inventorySourceAssertionCoverage.tenantId, scope.tenantId),
          inArray(inventorySourceAssertionCoverage.assertionId, assertionIds),
        ),
      )
      .pipe(Effect.mapError((cause) => unavailable(failureAssertionId, cause)));
    const coverageByAssertion = Map.groupBy(coverage, ({ assertionId }) => assertionId);
    const assertions = yield* Effect.forEach(
      unique,
      (row) =>
        decodeStored(row, scope.tenantId, coverageByAssertion.get(row.assertionId) ?? []).pipe(
          Effect.map((assertion) => [row.assertionId, assertion] as const),
        ),
      { concurrency: 1 },
    );
    return new Map(assertions);
  },
);

/** The set-based owner port: two statements, however many assertions are read. An unknown id is absent. */
export interface InventorySourceAssertionSetPersistence {
  readonly findByIds: (
    assertionIds: readonly InventorySourceAssertionId[],
  ) => Effect.Effect<ReadonlyMap<string, InventorySourceAssertion>, InventorySourceAssertionUnavailable>;
}

export const inventorySourceAssertionPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: Pick<OperationalScope, 'tenantId'>,
): InventorySourceAssertionPersistence & InventorySourceAssertionSetPersistence => {
  const findByIds: InventorySourceAssertionSetPersistence['findByIds'] = Effect.fn(
    'InventorySourceAssertionPersistence.findByIds',
  )(function* findSourceAssertionsByIds(assertionIds) {
    if (assertionIds.length === 0) {
      return new Map();
    }
    const rows = yield* transaction
      .select({
        assertionId: inventorySourceAssertions.assertionId,
        assertionJson: inventorySourceAssertions.assertionJson,
      })
      .from(inventorySourceAssertions)
      .where(
        and(
          eq(inventorySourceAssertions.tenantId, scope.tenantId),
          inArray(inventorySourceAssertions.assertionId, [...assertionIds]),
        ),
      )
      .pipe(Effect.mapError((cause) => unavailable(assertionIds[0], cause)));
    return yield* hydrateInventorySourceAssertions(transaction, scope, rows, assertionIds[0]);
  });

  const findById: InventorySourceAssertionPersistence['findById'] = (assertionId) =>
    findByIds([assertionId]).pipe(Effect.map((found) => Option.fromNullishOr([...found.values()][0])));

  const append: InventorySourceAssertionPersistence['append'] = Effect.fn('InventorySourceAssertionPersistence.append')(
    function* appendSourceAssertion(assertion) {
      if (assertion.positionRef.tenantId !== scope.tenantId || !Schema.is(InventorySourceAssertionSchema)(assertion)) {
        return yield* rejected(assertion.assertionId, 'INVALID_ASSERTION');
      }
      const [inserted] = yield* transaction
        .insert(inventorySourceAssertions)
        .values(assertionValues(assertion))
        .returning({ assertionJson: inventorySourceAssertions.assertionJson })
        .pipe(Effect.mapError((cause) => mapWriteError(assertion.assertionId, cause)));
      if (inserted === undefined) {
        return yield* unavailable(assertion.assertionId);
      }
      if (assertion.coverage.length > 0) {
        yield* transaction
          .insert(inventorySourceAssertionCoverage)
          .values(
            assertion.coverage.map((coverage) => ({
              assertionId: coverage.assertionId,
              effectId: coverage.effectId,
              ownerEvidenceRef: coverage.ownerEvidenceRef,
              relation: coverage.relation,
              tenantId: scope.tenantId,
            })),
          )
          .pipe(Effect.mapError((cause) => mapWriteError(assertion.assertionId, cause)));
      }
      return yield* Schema.decodeEffect(InventorySourceAssertionSchema)(inserted.assertionJson).pipe(
        Effect.mapError((cause) => unavailable(assertion.assertionId, cause)),
      );
    },
  );

  return Object.freeze({ append, findById, findByIds });
};
