import { Schema } from 'effect';

/**
 * Why an order refuses an ERP integrator report (RecordOrderErpImport). The code is stable for machines; `reason` is
 * one English sentence naming the rule and the conflicting values, never personal data.
 */
export const OrderErpConflictCodeSchema = Schema.Literals([
  /** The order has no import reported, or its last import report is a rejection. */
  'order_erp_not_imported',
  /** The order was imported, but its ERP state has not been reported yet. */
  'order_erp_state_missing',
  /** The order already holds the maximum number of ERP documents. */
  'order_erp_documents_limit',
  /** `erpDocument.number` differs from the document number the order was imported as. */
  'order_erp_document_mismatch',
  /** `erpDocument.id` differs from the ERP id the document was first reported with. */
  'order_erp_document_id_mismatch',
  /** The reported status is behind the order's. */
  'order_erp_status_backwards',
  /** The order is cancelled in OntOS; the ERP reports another status. */
  'order_erp_order_cancelled',
  /** `CANCELLED` for an order already shipped or delivered. */
  'order_erp_cancel_after_shipped',
  /** A write-verification test order, which the ERP may only cancel. */
  'order_erp_test_order',
  /** A payment on an order without a bank transfer or cash on delivery payment. */
  'order_erp_payment_missing',
  /** A payment on a card order: the payment gateway owns it. */
  'order_erp_payment_card',
  /** An import decision before Comgate confirmed the online payment. */
  'order_erp_payment_unconfirmed',
  /** The ERP export allowlist is configured and does not name the order's company. */
  'order_erp_company_not_approved',
  /** A freight estimate must not become an ERP invoice line. */
  'order_erp_shipping_unconfirmed',
  /** A payment that would make a cancelled order paid. */
  'order_erp_payment_cancelled_order',
  /** The payment's currency differs from the order's. */
  'order_erp_currency_mismatch',
  /** A paid amount lower than the one already reported. */
  'order_erp_paid_amount_decreased',
  /** The same `observedAt` as the stored report with different content. */
  'order_erp_observed_at_conflict',
  /** An imported order reported again with another document number or as rejected. */
  'order_erp_already_imported',
]);
export type OrderErpConflictCode = typeof OrderErpConflictCodeSchema.Type;

export class MerchandiseOrderErpConflict extends Schema.TaggedError<MerchandiseOrderErpConflict>()(
  'MerchandiseOrderErpConflict',
  {
    code: OrderErpConflictCodeSchema,
    reason: Schema.String,
  },
) {}
