import { Option } from 'effect';

import type { FinanceDocument, FinanceState, Invoice } from '../../shared/apis/records.ts';

/*
 * The staff view of Finance's invoices and uploaded documents: what a staff member who may open one of them in its
 * company reads (the detail reads `finance.billing.invoice.read` and `finance.billing.document.read`) and what OntOS
 * Search indexes of it. A company keeps its whole ledger in one revisioned state, so every view of one ledger
 * revision carries that revision.
 */

const DIRECTION_TEXT = { INCOMING: 'Přijatá', OUTGOING: 'Vydaná' } as const satisfies Readonly<
  Record<Invoice['direction'], string>
>;
const BUSINESS_TEXT = { CONFIRMED: 'Vystavená', DRAFT: 'Koncept', VOIDED: 'Stornovaná' } as const satisfies Readonly<
  Record<Invoice['businessState'], string>
>;
const PAYMENT_TEXT = {
  PAID: 'Uhrazená',
  PARTIALLY_PAID: 'Částečně uhrazená',
  UNPAID: 'Neuhrazená',
} as const satisfies Readonly<Record<Invoice['paymentState'], string>>;

/** The staff text of one invoice: only what its detail read shows; an absent text is `undefined`. */
export interface InvoiceStaffView {
  /** The counterparty's company id (IČO) the invoice names. */
  readonly companyId: Invoice['counterpartyCompanyId'];
  readonly counterparty: string | undefined;
  readonly documentNumber: string;
  readonly id: string;
  /** The issued invoice number, else the document number of a draft. */
  readonly number: string;
  /** The number of the order the invoice bills. */
  readonly orderNumber: string | undefined;
  readonly state: string;
  readonly total: string;
}

/** The staff text of one uploaded document: its file name and the invoice it belongs to. */
export interface DocumentStaffView {
  readonly fileName: string;
  readonly id: string;
  readonly invoice: string | undefined;
}

const money = (minor: number) => `${(minor / 100).toFixed(2)} CZK`;

/** The staff view of one invoice. */
export const invoiceStaffView = (invoice: Invoice): InvoiceStaffView => ({
  companyId: invoice.counterpartyCompanyId,
  counterparty: invoice.counterpartyName,
  documentNumber: invoice.documentNumber,
  id: invoice.ref.resourceId,
  number: invoice.number ?? invoice.documentNumber,
  orderNumber: invoice.sourceOrder?.number,
  state: [
    DIRECTION_TEXT[invoice.direction],
    BUSINESS_TEXT[invoice.businessState],
    PAYMENT_TEXT[invoice.paymentState],
  ].join(' · '),
  total: money(invoice.totalMinor),
});

/** The staff view of one document; `invoices` names the invoice it belongs to. */
export const documentStaffView = (
  document: FinanceDocument,
  invoices: ReadonlyMap<string, InvoiceStaffView>,
): DocumentStaffView => ({
  fileName: document.fileName,
  id: document.id,
  invoice: document.invoiceResourceId === undefined ? undefined : invoices.get(document.invoiceResourceId)?.number,
});

/** Every invoice and document of one ledger state as staff read them, keyed by id. */
export interface FinanceStaffViews {
  readonly documents: ReadonlyMap<string, DocumentStaffView>;
  readonly invoices: ReadonlyMap<string, InvoiceStaffView>;
}

/** The staff views of every invoice and document of `state`. */
export const financeStaffViews = (state: FinanceState): FinanceStaffViews => {
  const invoices = new Map(
    state.invoices.map((invoice) => [invoice.ref.resourceId, invoiceStaffView(invoice)] as const),
  );
  const documents = new Map(
    (state.documents ?? []).map((document) => [document.id, documentStaffView(document, invoices)] as const),
  );
  return { documents, invoices };
};

/** The view of the record `id` in `views`, if the ledger holds it. */
export const staffViewOf = <View>(views: ReadonlyMap<string, View>, id: string): Option.Option<View> =>
  Option.fromUndefinedOr(views.get(id));
