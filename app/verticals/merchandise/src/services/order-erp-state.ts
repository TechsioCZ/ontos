/**
 * What one ERP state report (RecordOrderErpImport `StateReported`) does to an imported order, decided from the order
 * alone. The ERP moves an order forward and may skip steps (NEW → SHIPPED), so the staff transition table does not
 * apply; it never moves an order back. The ERP's paid amount is the only writer of PAID for bank transfer and cash on
 * delivery; card payments belong to the gateway. A report the order cannot take fails with the rule it breaks.
 */
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import {
  ORDER_ERP_DOCUMENTS_MAX,
  OrderErpImportedSchema,
  OrderErpStateSchema,
  OrderPaymentSchema,
  OrderPaymentStatusSchema,
  OrderStatusSchema,
  orderCurrency,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import type {
  Order,
  OrderErpDocument,
  OrderErpDocumentFile,
  OrderErpDocumentReport,
  OrderErpState,
  OrderPayment,
  OrderPaymentErp,
  OrderStatus,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { MerchandiseOrderErpConflict } from '../../shared/actions/apply-command.ts';
import type { OrderErpStateReport } from '../../shared/actions/apply-command.ts';
import type { OrderErpConflictCode } from '../../shared/errors/merchandise-order-erp-conflict.ts';

/** Forward order of the states; CANCELLED stands apart and is reachable until the order is shipped. */
const statusRank = {
  CANCELLED: -1,
  CONFIRMED: 1,
  DELIVERED: 4,
  NEW: 0,
  PACKING: 2,
  SHIPPED: 3,
} satisfies Readonly<Record<OrderStatus, number>>;

/** The order's payment after the ERP's paid amount, with its status before and after. */
export const OrderErpPaymentChangeSchema = Schema.Struct({
  after: OrderPaymentStatusSchema,
  before: OrderPaymentStatusSchema,
  payment: OrderPaymentSchema,
});
export type OrderErpPaymentChange = typeof OrderErpPaymentChangeSchema.Type;

/** The report is older than the stored one: nothing changes. */
export const OrderErpStateStaleSchema = Schema.TaggedStruct('Stale', {});
/** The report holds nothing new: nothing changes. */
export const OrderErpStateUnchangedSchema = Schema.TaggedStruct('Unchanged', {});
/** The report changes the order: its ERP view, and maybe its status and payment. */
export const OrderErpStateApplySchema = Schema.TaggedStruct('Apply', {
  erpState: OrderErpStateSchema,
  payment: Schema.Option(OrderErpPaymentChangeSchema),
  status: Schema.Option(OrderStatusSchema),
});
export type OrderErpStateApply = typeof OrderErpStateApplySchema.Type;
export const OrderErpStateDecisionSchema = Schema.Union([
  OrderErpStateStaleSchema,
  OrderErpStateUnchangedSchema,
  OrderErpStateApplySchema,
]);
export type OrderErpStateDecision = typeof OrderErpStateDecisionSchema.Type;

/** One English sentence naming the rule and the conflicting values; never personal data. */
const refuse = (code: OrderErpConflictCode, reason: string) =>
  Effect.fail(new MerchandiseOrderErpConflict({ code, reason }));

type Mutable<Value> = { -readonly [Key in keyof Value]: Value[Key] };
/** The ERP view being assembled, optional fields added only when present. */
type ErpStateDraft = Mutable<OrderErpState>;
/** The ERP payment fact being assembled. */
type ErpPaymentDraft = Mutable<OrderPaymentErp>;

const sameDocument =
  (document: Pick<OrderErpDocumentReport, 'kind' | 'number'>) =>
  (candidate: Pick<OrderErpDocumentReport, 'kind' | 'number'>) =>
    candidate.kind === document.kind && candidate.number === document.number;

/** Reported documents keep the PDF already filed for the same kind and number: a state report never drops a file. */
const withStoredFiles = (
  reported: readonly OrderErpDocumentReport[],
  stored: readonly OrderErpDocument[],
): readonly OrderErpDocument[] =>
  reported.map((document) => {
    const file = stored.find(sameDocument(document))?.file;
    return file === undefined ? document : { ...document, file };
  });

/** The stored ERP view after the report: a field the report leaves out keeps its stored value. */
const nextErpState = (stored: OrderErpState | undefined, report: OrderErpStateReport): OrderErpState => {
  const next: ErpStateDraft = { erpDocumentId: report.erpDocument.id, observedAt: report.observedAt };
  const abraStatus = report.abraStatus ?? stored?.abraStatus;
  if (abraStatus !== undefined) {
    next.abraStatus = abraStatus;
  }
  const documents =
    report.documents === undefined ? stored?.documents : withStoredFiles(report.documents, stored?.documents ?? []);
  if (documents !== undefined) {
    next.documents = documents;
  }
  const shipments = report.shipments ?? stored?.shipments;
  if (shipments !== undefined) {
    next.shipments = shipments;
  }
  const status = report.status ?? stored?.status;
  if (status !== undefined) {
    next.status = status;
  }
  return next;
};

const contentOf = ({ observedAt: _observedAt, ...content }: OrderErpState) => computeCanonicalValueHash(content);

/** The report names the ERP document the order was imported as, under the ERP id it was first reported with. */
const requireImportedDocument = (order: Order, report: OrderErpStateReport) =>
  Option.match(Option.fromUndefinedOr(order.erpImport), {
    onNone: () =>
      refuse('order_erp_not_imported', 'The order has not been reported as imported yet; report its import first.'),
    onSome: (reported) =>
      Match.value(reported).pipe(
        Match.tag('Rejected', () =>
          refuse(
            'order_erp_not_imported',
            'The order was last reported as rejected by the ERP, not imported; report its import first.',
          ),
        ),
        Match.tag('Imported', ({ documentNumber }) => {
          if (documentNumber !== report.erpDocument.number) {
            return refuse(
              'order_erp_document_mismatch',
              `The order was imported as ERP document ${documentNumber}, not ${report.erpDocument.number}.`,
            );
          }
          const storedId = order.erpState?.erpDocumentId;
          return storedId === undefined || storedId === report.erpDocument.id
            ? Effect.void
            : refuse(
                'order_erp_document_id_mismatch',
                `ERP document ${documentNumber} was reported with ERP id ${storedId}, not ${report.erpDocument.id}.`,
              );
        }),
        Match.exhaustive,
      ),
  });

/** The order's new status, when the report moves it; a move the ERP may not make is refused. */
const statusChange = (current: OrderStatus, reported: OrderStatus | undefined) => {
  if (reported === undefined || reported === current) {
    return Effect.succeed(Option.none<OrderStatus>());
  }
  if (current === 'CANCELLED') {
    return refuse(
      'order_erp_order_cancelled',
      `The order is CANCELLED and stays cancelled; the ERP reports status ${reported}.`,
    );
  }
  if (reported === 'CANCELLED' && statusRank[current] >= statusRank.SHIPPED) {
    return refuse(
      'order_erp_cancel_after_shipped',
      `The ERP reports status CANCELLED but the order is already ${current}; a shipped order cannot be cancelled.`,
    );
  }
  if (reported !== 'CANCELLED' && statusRank[reported] < statusRank[current]) {
    return refuse(
      'order_erp_status_backwards',
      `The ERP reports status ${reported} but the order is already ${current}; the status never moves back.`,
    );
  }
  return Effect.succeed(Option.some(reported));
};

type PaymentReport = NonNullable<OrderErpStateReport['payment']>;

/** Bank transfer, cash on delivery and cash at the store only, in the order's currency, never a lower amount than one recorded. */
const offlinePayment = (order: Order, paid: PaymentReport) => {
  const { payment } = order;
  if (payment === undefined) {
    return refuse(
      'order_erp_payment_missing',
      'The order has no bank transfer, cash on delivery or cash at the store payment, so the ERP payment cannot be recorded.',
    );
  }
  if (payment.method === 'ONLINE_GATEWAY') {
    return refuse(
      'order_erp_payment_card',
      'The order is paid by card through the payment gateway, so the ERP payment is not recorded.',
    );
  }
  const currency = orderCurrency(order);
  if (paid.currencyCode !== currency) {
    return refuse(
      'order_erp_currency_mismatch',
      `The ERP payment is in ${paid.currencyCode} but the order is in ${currency}.`,
    );
  }
  if (payment.erp !== undefined && paid.paidMinor < payment.erp.paidMinor) {
    return refuse(
      'order_erp_paid_amount_decreased',
      `The ERP reports paidMinor ${paid.paidMinor}, lower than the paidMinor ${payment.erp.paidMinor} already reported; a paid amount never decreases.`,
    );
  }
  return Effect.succeed(payment);
};

const samePaidAt = (left: DateTime.Utc | undefined, right: DateTime.Utc | undefined) =>
  left === undefined || right === undefined ? left === right : DateTime.Equivalence(left, right);

const erpPaymentOf = (report: OrderErpStateReport, paid: PaymentReport, now: DateTime.Utc): OrderPaymentErp => {
  const erp: ErpPaymentDraft = {
    documentNumber: paid.documentNumber ?? report.erpDocument.number,
    paidMinor: paid.paidMinor,
    reportedAt: now,
  };
  if (paid.paidAt !== undefined) {
    erp.paidAt = paid.paidAt;
  }
  return erp;
};

/** The payment after the ERP's paid amount: PAID once it reaches the order total, never on a cancelled order. */
const paymentChange = Effect.fn('Merchandise.orderErpPaymentChange')(function* paymentChange(
  order: Order,
  report: OrderErpStateReport,
  finalStatus: OrderStatus,
  now: DateTime.Utc,
) {
  if (report.payment === undefined) {
    return Option.none<OrderErpPaymentChange>();
  }
  const payment: OrderPayment = yield* offlinePayment(order, report.payment);
  const erp = erpPaymentOf(report, report.payment, now);
  const previous = payment.erp;
  if (
    previous !== undefined &&
    previous.paidMinor === erp.paidMinor &&
    previous.documentNumber === erp.documentNumber &&
    samePaidAt(previous.paidAt, erp.paidAt)
  ) {
    return Option.none<OrderErpPaymentChange>();
  }
  const before = payment.status ?? 'UNPAID';
  const after = erp.paidMinor >= order.totalMinor ? 'PAID' : before;
  if (after === 'PAID' && before !== 'PAID' && finalStatus === 'CANCELLED') {
    return yield* refuse(
      'order_erp_payment_cancelled_order',
      `The ERP reports paidMinor ${erp.paidMinor} of the ${order.totalMinor} order total but the order is CANCELLED; a cancelled order never becomes paid.`,
    );
  }
  return Option.some({ after, before, payment: { ...payment, erp, status: after, updatedAt: now } });
});

export const orderErpStateOf = Effect.fn('Merchandise.orderErpStateOf')(function* orderErpStateOf(
  order: Order,
  report: OrderErpStateReport,
  now: DateTime.Utc,
) {
  yield* requireImportedDocument(order, report);
  const stored = order.erpState;
  if (stored !== undefined && DateTime.isLessThan(report.observedAt, stored.observedAt)) {
    return OrderErpStateStaleSchema.make({});
  }
  const status = yield* statusChange(order.status, report.status);
  const payment = yield* paymentChange(
    order,
    report,
    Option.getOrElse(status, () => order.status),
    now,
  );
  const erpState = nextErpState(stored, report);
  if (stored === undefined) {
    return OrderErpStateApplySchema.make({ erpState, payment, status });
  }
  if (Option.isNone(status) && Option.isNone(payment) && contentOf(stored) === contentOf(erpState)) {
    return OrderErpStateUnchangedSchema.make({});
  }
  if (DateTime.Equivalence(report.observedAt, stored.observedAt)) {
    return yield* refuse(
      'order_erp_observed_at_conflict',
      `A report observed at ${DateTime.formatIso(report.observedAt)} is already stored with different content; send a new observedAt.`,
    );
  }
  return OrderErpStateApplySchema.make({ erpState, payment, status });
});

/** What filing one document's PDF does: the order's ERP view after it, and the file it replaced, if any. */
const OrderErpDocumentFilingApplySchema = Schema.TaggedStruct('Apply', {
  erpState: OrderErpStateSchema,
  replacedMediaAssetId: Schema.Option(Schema.String),
});
export const OrderErpDocumentFilingSchema = Schema.Union([
  OrderErpStateUnchangedSchema,
  OrderErpDocumentFilingApplySchema,
]);
export type OrderErpDocumentFiling = typeof OrderErpDocumentFilingSchema.Type;

/**
 * The order's ERP view after the PDF of one of its documents was stored: the document of the same kind and number takes
 * the file and the metadata sent with it, or is added. Only an order whose ERP state was reported takes documents.
 */
export const orderErpDocumentFiled = Effect.fn('Merchandise.orderErpDocumentFiled')(function* orderErpDocumentFiled(
  order: Order,
  document: OrderErpDocumentReport,
  file: OrderErpDocumentFile,
) {
  const stored = order.erpState;
  if (!Schema.is(OrderErpImportedSchema)(order.erpImport)) {
    return yield* refuse(
      'order_erp_not_imported',
      'The order has not been reported as imported yet; report its import first.',
    );
  }
  if (stored === undefined) {
    return yield* refuse(
      'order_erp_state_missing',
      'The order has no ERP state reported yet; report its erp-state before sending its documents.',
    );
  }
  const documents = stored.documents ?? [];
  const index = documents.findIndex(sameDocument(document));
  const previous = documents[index];
  const filed: OrderErpDocument = { ...previous, ...document, file };
  if (previous !== undefined && computeCanonicalValueHash(previous) === computeCanonicalValueHash(filed)) {
    return OrderErpStateUnchangedSchema.make({});
  }
  if (previous === undefined && documents.length >= ORDER_ERP_DOCUMENTS_MAX) {
    return yield* refuse(
      'order_erp_documents_limit',
      `The order already holds ${ORDER_ERP_DOCUMENTS_MAX} ERP documents; another document is refused.`,
    );
  }
  const replaced = previous?.file?.mediaAssetId;
  return OrderErpDocumentFilingApplySchema.make({
    erpState: {
      ...stored,
      documents:
        previous === undefined
          ? [...documents, filed]
          : documents.map((candidate, position) => (position === index ? filed : candidate)),
    },
    replacedMediaAssetId:
      replaced === undefined || replaced === file.mediaAssetId ? Option.none() : Option.some(replaced),
  });
});
