import type { OperationalScope, OutboxWorkerLegalEntityScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import {
  staffFirstBuildScope,
  staffOwnerFirstBuildSweep,
  withStaffWriterOf,
} from '@app/core-runtime/search/foundation/staff-first-build';
import { coreSearchHitTitle } from '@app/core-runtime/search/structured/contracts';
import { and, eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import { FinancePersistenceUnavailable } from '../../shared/actions/apply-command.ts';
import type { FinanceState, Invoice } from '../../shared/apis/records.ts';
import { financeStates } from '../database/schema.ts';
import {
  backfillDocumentStaffIndexEntry,
  documentStaffIndexUnit,
  tombstoneDocumentStaffIndexEntry,
  upsertDocumentStaffIndexEntry,
} from '../search/document.staff-index.ts';
import type { DocumentStaffIndexEntry } from '../search/document.staff-index.ts';
import {
  backfillInvoiceStaffIndexEntry,
  invoiceStaffIndexUnit,
  tombstoneInvoiceStaffIndexEntry,
  upsertInvoiceStaffIndexEntry,
} from '../search/invoice.staff-index.ts';
import type { InvoiceStaffIndexContradictoryGrants, InvoiceStaffIndexEntry } from '../search/invoice.staff-index.ts';
import { decodeFinanceState } from './finance-state-repository.ts';
import { financeStaffViews } from './finance-staff-records.ts';
import type { DocumentStaffView, InvoiceStaffView } from './finance-staff-records.ts';

/*
 * The Invoice (`finance.billing.invoice`) and Document (`finance.billing.document`) units of the OntOS Search staff
 * corpus. Both are decided in their company under the detail reads `finance.billing.invoice.read` and
 * `finance.billing.document.read`, which show every invoice and uploaded document of the company's ledger, so an entry
 * carries its company and the record id as its record key.
 *
 * An Invoice shows its number (title), its invoice, document and order numbers and its counterparty's company id
 * (exact codes, so a number prefix finds it as you type), its counterparty's name, state and total (secondary). It is
 * related to its Counterparty, which Party Registry names as an alias of its Party: staff who may see that Party find
 * the invoice by its current name. A Document shows its file name (title) and the number of its invoice (secondary).
 *
 * A company keeps its ledger as one revisioned state. Every save of it writes, in its own transaction, the entries of the
 * invoices and documents it changed and withdraws the ones it removed, versioned by the saved revision: an Action in
 * the Action's transaction, the won-opportunity worker through its scoped routines in the worker transaction that
 * drafted the invoice. A first build fills each unit.
 */

/** Every indexed fact is shown by the detail read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });
const optionalShown = (value: string | undefined) => (value === undefined ? undefined : shown(value));
const codes = (values: readonly (string | undefined)[]) =>
  [...new Set(values.flatMap((value) => (value === undefined || value.trim() === '' ? [] : [value.trim()])))]
    .toSorted()
    .map(shown);

/** The staff entry of one invoice of a ledger at `version`. */
export const invoiceStaffIndexEntry = (
  invoice: Invoice,
  view: InvoiceStaffView,
  legalEntityId: string,
  version: string,
): InvoiceStaffIndexEntry => ({
  fields: {
    companyId: codes([view.companyId]),
    counterparty: optionalShown(view.counterparty),
    invoiceNumber: codes([view.number, view.documentNumber]),
    // The word the staff calls the record by is part of its searched title, so "Faktu" finds invoices.
    number: shown(`Faktura ${view.number}`),
    orderNumber: codes([view.orderNumber]),
    state: shown(view.state),
    total: shown(view.total),
  },
  legalEntityId,
  listAccess: { recordKey: view.id },
  // The Counterparty names its Party in Party Registry's own staff entry, under that entry's own rules.
  related: { counterparty: invoice.counterpartyRef.resourceId },
  resourceId: view.id,
  // The number is the title; the counterparty, state and total tell invoices apart in a list of hits.
  title: coreSearchHitTitle(
    `Faktura ${view.number}`,
    [view.counterparty, view.state, view.total].filter((part) => part !== undefined && part !== '').join(' · '),
  ),
  version,
});

/** The staff entry of one uploaded document of a ledger at `version`. */
export const documentStaffIndexEntry = (
  view: DocumentStaffView,
  legalEntityId: string,
  version: string,
): DocumentStaffIndexEntry => ({
  fields: { fileName: shown(view.fileName), invoice: optionalShown(view.invoice) },
  legalEntityId,
  listAccess: { recordKey: view.id },
  resourceId: view.id,
  title: view.fileName,
  version,
});

/** The staff entries of one unit of a ledger state, and the text each indexes as one key, by record id. */
interface LedgerUnit<Entry> {
  readonly entries: ReadonlyMap<string, Entry>;
  readonly keys: ReadonlyMap<string, string>;
}

/** Every staff entry of one ledger state at one version. */
interface LedgerEntries {
  readonly documents: LedgerUnit<DocumentStaffIndexEntry>;
  readonly invoices: LedgerUnit<InvoiceStaffIndexEntry>;
}

/** The text a view indexes as one stable key: equal keys index the same text. */
const viewKey = (view: DocumentStaffView | InvoiceStaffView, ...related: readonly string[]) =>
  [
    ...Object.values(view).map((value) => (Array.isArray(value) ? value.join('\u0002') : String(value ?? ''))),
    ...related,
  ].join('\u0001');

/** One unit of a ledger from its rows. */
const ledgerUnit = <Entry>(
  rows: readonly { readonly entry: Entry; readonly id: string; readonly key: string }[],
): LedgerUnit<Entry> => ({
  entries: new Map(rows.map(({ entry, id }) => [id, entry] as const)),
  keys: new Map(rows.map(({ id, key }) => [id, key] as const)),
});

const ledgerEntries = (state: FinanceState, legalEntityId: string, revision: number): LedgerEntries => {
  const version = String(revision);
  const views = financeStaffViews(state);
  const invoices = state.invoices.flatMap((invoice) => {
    const view = views.invoices.get(invoice.ref.resourceId);
    return view === undefined
      ? []
      : [
          {
            entry: invoiceStaffIndexEntry(invoice, view, legalEntityId, version),
            id: view.id,
            key: viewKey(view, invoice.counterpartyRef.resourceId),
          },
        ];
  });
  const documents = [...views.documents.values()].map((view) => ({
    entry: documentStaffIndexEntry(view, legalEntityId, version),
    id: view.id,
    key: viewKey(view),
  }));
  return { documents: ledgerUnit(documents), invoices: ledgerUnit(invoices) };
};

/** The entries `after` holds that `before` lacks or keys otherwise; every entry when `before` is unknown. */
const changed = <Entry>(after: LedgerUnit<Entry>, before: LedgerUnit<Entry> | undefined) =>
  [...after.entries.entries()].flatMap(([id, entry]) =>
    before !== undefined && before.keys.get(id) === after.keys.get(id) ? [] : [entry],
  );

/** The ids `before` holds that `after` no longer does. */
const removed = <Entry>(after: LedgerUnit<Entry>, before: LedgerUnit<Entry>) =>
  [...before.entries.keys()].filter((id) => !after.entries.has(id));

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new FinancePersistenceUnavailable({
      code: 'finance_persistence_unavailable',
      reason: 'The ledger could not be written to staff search',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** A refused staff write fails the save: the ledger and its entries commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | InvoiceStaffIndexContradictoryGrants) =>
  Effect.logWarning('A Finance staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(Effect.fail(unavailable(failure))),
  );

/** What one save writes to staff search. */
interface LedgerWrites {
  readonly documents: readonly DocumentStaffIndexEntry[];
  readonly invoices: readonly InvoiceStaffIndexEntry[];
  readonly removedDocuments: readonly string[];
  readonly removedInvoices: readonly string[];
}

const writeLedger = Effect.fn('FinanceStaffIndex.writeLedger')(function* writeLedger(
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  legalEntityId: string,
  version: string,
  writes: LedgerWrites,
) {
  const failures = {
    CoreSearchProjectionInvalid: refused,
    CoreSearchProjectionUnavailable: refused,
    CoreSearchStaffNotProvisioned: refused,
  } as const;
  yield* Effect.forEach(
    writes.invoices,
    (entry) =>
      withStaffWriterOf(transaction, upsertInvoiceStaffIndexEntry(entry, scope)).pipe(
        Effect.catchTags({ ...failures, InvoiceStaffIndexContradictoryGrants: refused }),
      ),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    writes.removedInvoices,
    (id) =>
      withStaffWriterOf(transaction, tombstoneInvoiceStaffIndexEntry(id, version, legalEntityId, scope)).pipe(
        Effect.catchTags(failures),
      ),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    writes.documents,
    (entry) =>
      withStaffWriterOf(transaction, upsertDocumentStaffIndexEntry(entry, scope)).pipe(Effect.catchTags(failures)),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    writes.removedDocuments,
    (id) =>
      withStaffWriterOf(transaction, tombstoneDocumentStaffIndexEntry(id, version, legalEntityId, scope)).pipe(
        Effect.catchTags(failures),
      ),
    { concurrency: 1, discard: true },
  );
});

/** A ledger at one revision: its state as a transaction read or saved it. */
export interface StaffLedger {
  readonly revision: number;
  readonly state: FinanceState;
}

/**
 * Writes, in the business transaction `transaction` that saved the ledger, the staff entries of what the save changed:
 * `before` as the transaction read it and `after` as it saved it. Every save of a ledger writes its entries in its own
 * transaction, so staff search always holds `before`.
 */
export const writeFinanceStaffEntries = Effect.fn('FinanceStaffIndex.write')(function* writeFinanceStaffEntries(
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  before: StaffLedger,
  after: StaffLedger,
) {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return yield* unavailable();
  }
  const previous = ledgerEntries(before.state, legalEntityId, before.revision);
  const next = ledgerEntries(after.state, legalEntityId, after.revision);
  return yield* writeLedger(transaction, scope, legalEntityId, String(after.revision), {
    documents: changed(next.documents, previous.documents),
    invoices: changed(next.invoices, previous.invoices),
    removedDocuments: removed(next.documents, previous.documents),
    removedInvoices: removed(next.invoices, previous.invoices),
  });
});

/** The system principal Finance's staff search builds and its won-opportunity worker write as; it names no person. */
const STAFF_PRINCIPAL = '7c000000-0000-4000-8000-00000000f201';
/** Records backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/**
 * Writes the staff entries of a ledger the won-opportunity worker saved, through the worker's own scoped routines: they
 * commit or roll back with the worker transaction that saved the ledger.
 */
export const writeFinanceStaffEntriesForWorker = Effect.fn('FinanceStaffIndex.writeForWorker')(
  function* writeFinanceStaffEntriesForWorker(
    scope: Pick<OutboxWorkerLegalEntityScope, 'legalEntityId' | 'routineInvoker' | 'tenantId'>,
    before: StaffLedger,
    after: StaffLedger,
  ) {
    const system = yield* staffFirstBuildScope(invoiceStaffIndexUnit.moduleId, STAFF_PRINCIPAL, scope.tenantId).pipe(
      Effect.mapError(unavailable),
    );
    const operational: OperationalScope = {
      ...system,
      correlationId: `${invoiceStaffIndexUnit.moduleId}:worker-ledger:${scope.legalEntityId}:${String(after.revision)}`,
      legalEntityId: scope.legalEntityId,
    };
    return yield* writeFinanceStaffEntries(
      {
        invoke: scope.routineInvoker.invoke,
        scope: { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId },
      },
      operational,
      before,
      after,
    );
  },
);

/** The company's ledger in `transaction`, decoded; none when the company keeps none. */
const companyLedger = Effect.fn('FinanceStaffIndex.companyLedger')(function* companyLedger(
  transaction: ScopedTransactionExecutor,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return [];
  }
  const rows = yield* transaction
    .select({ revision: financeStates.revision, state: financeStates.state })
    .from(financeStates)
    .where(and(eq(financeStates.tenantId, tenantId), eq(financeStates.legalEntityId, legalEntityId)))
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  return yield* Effect.forEach(
    rows,
    (row) =>
      decodeFinanceState(row, transaction.scope).pipe(
        Effect.map((ledger) => ({ ...ledger, entries: ledgerEntries(ledger.state, legalEntityId, ledger.revision) })),
      ),
    { concurrency: 1 },
  );
});

/** One page of a company's ledger records after `after`, in id order. */
const ledgerPage = <Entry extends { readonly resourceId: string }>(
  transaction: ScopedTransactionExecutor,
  pick: (entries: LedgerEntries) => LedgerUnit<Entry>,
  after: string | undefined,
  limit: number,
) =>
  companyLedger(transaction).pipe(
    Effect.map(([ledger]) =>
      ledger === undefined
        ? []
        : [...pick(ledger.entries).entries.values()]
            .filter(({ resourceId }) => after === undefined || resourceId > after)
            .toSorted((left, right) => (left.resourceId < right.resourceId ? -1 : 1))
            .slice(0, limit),
    ),
  );

/** The first build of the Invoice unit: every company's invoices, read in that company's session. */
const InvoiceStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (entry: InvoiceStaffIndexEntry, rebuildEpoch, scope) =>
    backfillInvoiceStaffIndexEntry(entry, rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: STAFF_PRINCIPAL,
  readPage: (transaction, after, limit) => ledgerPage(transaction, ({ invoices }) => invoices, after, limit),
  resourceId: (entry) => entry.resourceId,
  unit: invoiceStaffIndexUnit,
});

/** The first build of the Document unit: every company's uploaded documents, read in that company's session. */
const DocumentStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (entry: DocumentStaffIndexEntry, rebuildEpoch, scope) =>
    backfillDocumentStaffIndexEntry(entry, rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: STAFF_PRINCIPAL,
  readPage: (transaction, after, limit) => ledgerPage(transaction, ({ documents }) => documents, after, limit),
  resourceId: (entry) => entry.resourceId,
  unit: documentStaffIndexUnit,
});

/** Finance's staff search first builds in its API host: the Invoice and Document units. */
export const FinanceStaffFirstBuildLive = Layer.mergeAll(InvoiceStaffFirstBuildLive, DocumentStaffFirstBuildLive);
