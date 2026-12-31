import { Effect, Schema } from 'effect';

import {
  InventorySourceImportOutcomeSchema,
  InventorySourceImportUnavailable,
} from '../domain/inventory-source-import-outcome.ts';
import {
  InventorySourceAssertionIdSchema,
  InventorySourceAssertionProposalSchema,
} from '../domain/inventory-source-assertion.ts';
import { StockPositionRefSchema } from '../resources/stock-position.ts';

const sameRef = (left: typeof StockPositionRefSchema.Type, right: typeof StockPositionRefSchema.Type) =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

export const ImportSourceAssertionPayloadSchema = Schema.Struct({
  authorizationTargetRef: StockPositionRefSchema,
  correctSourceUnit: Schema.optionalKey(Schema.Literal(true)),
  /** Required for staff edits; only an independently verified source workload can omit the accepted base. */
  expectedCurrentAssertionId: Schema.optionalKey(InventorySourceAssertionIdSchema),
  items: Schema.Array(InventorySourceAssertionProposalSchema).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  /**
   * For a source that states a figure without saying when it observed it: an item whose quantity its stream already
   * holds is answered as an unchanged DUPLICATE and no observation is written.
   */
  skipUnchangedQuantity: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter(
    ({ correctSourceUnit, expectedCurrentAssertionId, items }) =>
      correctSourceUnit === undefined ||
      (items.length === 1 && expectedCurrentAssertionId === undefined) ||
      'A source unit correction requires one independent observation',
  ),
  Schema.makeFilter(
    ({ expectedCurrentAssertionId, items }) =>
      expectedCurrentAssertionId === undefined ||
      items.length === 1 ||
      'A replacement must name exactly one observation',
  ),
  Schema.makeFilter(({ authorizationTargetRef, items }) =>
    items.every(({ positionRef }) => sameRef(positionRef, authorizationTargetRef))
      ? undefined
      : 'Every Inventory Source Assertion in a batch must share the exact authorization target Position',
  ),
);
export type ImportSourceAssertionPayload = typeof ImportSourceAssertionPayloadSchema.Type;

/**
 * Exact public Core request-hash projection. Position is an owner authorization fact, while this
 * Action has no record accessTarget; its Core hash target is therefore empty. This computes no
 * permission, receipt or proof of commit and performs no write.
 */
export const prepareImportSourceAssertionRequestIdentity = (payload: ImportSourceAssertionPayload) =>
  Schema.decodeUnknownEffect(ImportSourceAssertionPayloadSchema, { onExcessProperty: 'error' })(payload).pipe(
    Effect.flatMap(Schema.encodeEffect(ImportSourceAssertionPayloadSchema)),
    Effect.map((normalizedPayload) => ({
      actionKey: 'commerce.inventory.import-source-assertion' as const,
      normalizedPayload,
      owningModuleKey: 'commerce.inventory' as const,
      schemaVersion: '1' as const,
      target: {},
    })),
  );

const nonNegativeInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

export const InventorySourceImportBatchSummarySchema = Schema.Struct({
  accepted: nonNegativeInt,
  allItemsDeterminate: Schema.Boolean,
  duplicates: nonNegativeInt,
  indeterminate: nonNegativeInt,
  rejected: nonNegativeInt,
  stale: nonNegativeInt,
});
export type InventorySourceImportBatchSummary = typeof InventorySourceImportBatchSummarySchema.Type;

export const ImportSourceAssertionResultSchema = Schema.Struct({
  items: Schema.Array(InventorySourceImportOutcomeSchema),
  summary: InventorySourceImportBatchSummarySchema,
});
export type ImportSourceAssertionResult = typeof ImportSourceAssertionResultSchema.Type;

export class InventorySourceImportRequestRejected extends Schema.TaggedError<InventorySourceImportRequestRejected>()(
  'InventorySourceImportRequestRejected',
  {
    code: Schema.Literal('inventory_source_import_request_rejected'),
    reason: Schema.Literals([
      'Every Inventory Source Assertion must belong to the trusted Tenant',
      'Every Inventory Source Assertion must match the exact authorization target Position',
      'A stock edit must name the accepted assertion it replaces',
    ]),
  },
) {}

export const ImportSourceAssertionErrorSchema = Schema.Union([
  InventorySourceImportRequestRejected,
  InventorySourceImportUnavailable,
]);
