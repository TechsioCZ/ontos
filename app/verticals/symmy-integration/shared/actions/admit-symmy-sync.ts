import { Schema } from 'effect';
import { SyncAdmissionIdSchema } from '../resources/sync-admission.ts';
import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { AdmitSymmyJobPayloadSchema, SymmyJobRequestPartSchema } from '../domain/symmy-job-admission.ts';
import {
  SymmyCustomerGroupDefinitionFactsSchema,
  SymmyCustomerGroupRowsSchema,
} from '../domain/symmy-customer-group-batch.ts';
import { SymmyPinnedJobPlanSchema } from '../domain/symmy-job-execution.ts';
import { SymmyStockPositionFactsSchema, SymmyStockRowsSchema } from '../domain/symmy-stock-batch.ts';

export const AdmitSymmySyncPayloadSchema = Schema.Struct({
  /** The public customer groups. The route enrollment, not the caller, supplies every source fact. */
  customerGroups: Schema.optionalKey(SymmyCustomerGroupRowsSchema),
  /**
   * What the owner held for each group code, read for the route. It is a fence for a new admission, never caller
   * intent, so the replay of a saved admission carries none.
   */
  groupFacts: Schema.optionalKey(SymmyCustomerGroupDefinitionFactsSchema),
  idempotencyKey: AdmitSymmyJobPayloadSchema.fields.idempotencyKey,
  /**
   * The part of the caller's request this admission is, as a durable one names it, so that the caller's key stays
   * bound to one body. A request that is one admission names no part.
   */
  requestPart: Schema.optionalKey(SymmyJobRequestPartSchema),
  routeKey: Schema.Literals(['customerGroupsBatch', 'inventoryStockBatch']),
  /** The public stock rows. The route enrollment, not the caller, supplies every other stock fact. */
  stock: Schema.optionalKey(SymmyStockRowsSchema),
  /** Current public Inventory resolution answers. Omitted on replay, like groupFacts. */
  stockFacts: Schema.optionalKey(SymmyStockPositionFactsSchema),
  /**
   * The rows, by index, that their owner could not resolve when they were read. A new admission holds them without an
   * effect and answers them as unsupported. The rows stay caller intent and this list never is, so a repeat of the
   * request replays this admission whatever its owner resolves by then, and admits these rows under a key of their own.
   */
  unresolvedRows: Schema.optionalKey(
    Schema.NonEmptyArray(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).check(Schema.isUnique()),
  ),
}).check(
  Schema.makeFilter(
    ({ customerGroups, groupFacts, routeKey, stock, stockFacts }) =>
      (routeKey === 'inventoryStockBatch'
        ? stock !== undefined && customerGroups === undefined && groupFacts === undefined
        : stock === undefined && stockFacts === undefined && customerGroups !== undefined) ||
      'Send stock rows only to the stock route, and customer groups with any definition facts only to the group route',
  ),
  Schema.makeFilter(({ customerGroups, stock, unresolvedRows }) => {
    const rows = (stock ?? customerGroups ?? []).length;
    return (
      unresolvedRows === undefined ||
      (unresolvedRows.length < rows && unresolvedRows.every((index) => index < rows)) ||
      'Unresolved rows are rows of the admission, and at least one other row is resolved'
    );
  }),
);
export type AdmitSymmySyncPayload = typeof AdmitSymmySyncPayloadSchema.Type;
export const AdmitSymmySyncResultSchema = Schema.Struct({
  admissionId: SyncAdmissionIdSchema,
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  plan: SymmyPinnedJobPlanSchema,
  replayed: Schema.Boolean,
  tenantId: TenantIdSchema,
});
export type AdmitSymmySyncResult = typeof AdmitSymmySyncResultSchema.Type;
export class AdmitSymmySyncRejected extends Schema.TaggedError<AdmitSymmySyncRejected>()('AdmitSymmySyncRejected', {
  code: Schema.Literals([
    'symmy_sync_route_denied',
    'symmy_sync_intent_conflict',
    'symmy_sync_stock_assertion_denied',
    'symmy_sync_unavailable',
  ]),
  reason: Schema.String,
}) {}
