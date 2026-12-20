import { Match, Schema } from 'effect';
import { SyncAdmissionIdSchema } from '../resources/sync-admission.ts';
import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { AdmitSymmyJobPayloadSchema } from '../domain/symmy-job-admission.ts';
import {
  SymmyCustomerGroupDefinitionFactsSchema,
  SymmyCustomerGroupRowsSchema,
  SymmyGroupCustomerRowsSchema,
} from '../domain/symmy-customer-group-batch.ts';
import { SymmyPinnedJobPlanSchema } from '../domain/symmy-job-execution.ts';
import { SymmyStockPositionFactsSchema, SymmyStockRowsSchema } from '../domain/symmy-stock-batch.ts';
import { SymmyPriceListCodeSchema } from '../domain/symmy-price-list-batch.ts';
import { SymmyPriceListCustomersFactsSchema } from '../domain/symmy-price-list-customers.ts';
import { SymmyInvoiceRowsSchema } from '../domain/symmy-invoices.ts';

export const AdmitSymmySyncPayloadSchema = Schema.Struct({
  /** The public customer groups. The route enrollment, not the caller, supplies every source fact. */
  customerGroups: Schema.optionalKey(SymmyCustomerGroupRowsSchema),
  /**
   * What the owner held for each group code, read for the route. It is a fence for a new admission, never caller
   * intent, so the replay of a saved admission carries none.
   */
  groupFacts: Schema.optionalKey(SymmyCustomerGroupDefinitionFactsSchema),
  idempotencyKey: AdmitSymmyJobPayloadSchema.fields.idempotencyKey,
  /** The public invoices. The route enrollment supplies their source. */
  invoices: Schema.optionalKey(SymmyInvoiceRowsSchema),
  /** The list the customers are assigned to, as the path named it. */
  priceListCode: Schema.optionalKey(SymmyPriceListCodeSchema),
  /** The public customers of one price list. The route enrollment supplies their source. */
  priceListCustomers: Schema.optionalKey(SymmyGroupCustomerRowsSchema),
  /** The list's price group and the customers' current profiles. Omitted on replay, like groupFacts. */
  priceListFacts: Schema.optionalKey(SymmyPriceListCustomersFactsSchema),
  routeKey: Schema.Literals(['customerGroupsBatch', 'inventoryStockBatch', 'invoicesBatch', 'priceListCustomersBatch']),
  /** The public stock rows. The route enrollment, not the caller, supplies every other stock fact. */
  stock: Schema.optionalKey(SymmyStockRowsSchema),
  /** Current public Inventory resolution answers. Omitted on replay, like groupFacts. */
  stockFacts: Schema.optionalKey(SymmyStockPositionFactsSchema),
}).check(
  Schema.makeFilter((payload) => {
    const { customerGroups, groupFacts, invoices, priceListCode, priceListCustomers, priceListFacts, routeKey, stock } =
      payload;
    const carried = [
      customerGroups !== undefined || groupFacts !== undefined,
      stock !== undefined || payload.stockFacts !== undefined,
      priceListCode !== undefined || priceListCustomers !== undefined || priceListFacts !== undefined,
      invoices !== undefined,
    ].filter(Boolean).length;
    const own = Match.value(routeKey).pipe(
      Match.when('inventoryStockBatch', () => stock !== undefined),
      Match.when('customerGroupsBatch', () => customerGroups !== undefined),
      Match.when('priceListCustomersBatch', () => priceListCode !== undefined && priceListCustomers !== undefined),
      Match.when('invoicesBatch', () => invoices !== undefined),
      Match.exhaustive,
    );
    return (own && carried === 1) || 'Send each synchronous route only its own rows and facts';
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
