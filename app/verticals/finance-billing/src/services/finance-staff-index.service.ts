import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import {
  staffFirstBuildCompanies,
  staffFirstBuildScope,
  staffFirstBuildSweep,
  staffFirstBuildTransaction,
  staffOwnerFirstBuildSweep,
  withStaffWriterOf,
} from '@app/core-runtime/search/foundation/staff-first-build';
import { and, eq, lt } from 'drizzle-orm';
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
 * A company keeps its ledger as one revisioned state. Every Action that saves it writes, in its own transaction, the
 * entries of the invoices and documents it changed and withdraws the ones it removed, versioned by the saved revision,
 * and records that revision as the one staff search holds. The won-opportunity worker saves a ledger through its own
 * routine and has no staff writer: its ledger is left behind the revision staff search holds, the next Action on it
 * writes the whole ledger, and the host's catch-up does so within 30 seconds. A first build fills each unit.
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
    number: shown(view.number),
    orderNumber: codes([view.orderNumber]),
    state: shown(view.state),
    total: shown(view.total),
  },
  legalEntityId,
  listAccess: { recordKey: view.id },
  // The Counterparty names its Party in Party Registry's own staff entry, under that entry's own rules.
  related: { counterparty: invoice.counterpartyRef.resourceId },
  resourceId: view.id,
  title: view.counterparty === undefined ? `Faktura ${view.number}` : `Faktura ${view.number} – ${view.counterparty}`,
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
  transaction: ScopedTransactionExecutor,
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

/** A ledger as one transaction read it, with the revision staff search held then. */
export interface StaffLedgerBefore {
  readonly revision: number;
  readonly staffIndexedRevision: number;
  readonly state: FinanceState;
}

/**
 * Writes, in the Action's business transaction `transaction`, the staff entries of the ledger the Action saved:
 * `before` as it read it and `after` as it saved it. When staff search held `before`, only what the save changed is
 * written; when a worker saved the ledger since, its whole state is.
 */
export const writeFinanceStaffEntries = Effect.fn('FinanceStaffIndex.write')(function* writeFinanceStaffEntries(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  before: StaffLedgerBefore,
  after: { readonly revision: number; readonly state: FinanceState },
) {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return yield* unavailable();
  }
  const previous = ledgerEntries(before.state, legalEntityId, before.revision);
  const next = ledgerEntries(after.state, legalEntityId, after.revision);
  const held = before.staffIndexedRevision === before.revision;
  return yield* writeLedger(transaction, scope, legalEntityId, String(after.revision), {
    documents: changed(next.documents, held ? previous.documents : undefined),
    invoices: changed(next.invoices, held ? previous.invoices : undefined),
    removedDocuments: removed(next.documents, previous.documents),
    removedInvoices: removed(next.invoices, previous.invoices),
  });
});

/** The system principal Finance's staff search builds and catch-ups run as; it names no person. */
const STAFF_PRINCIPAL = '7c000000-0000-4000-8000-00000000f201';
/** Records backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The company's ledger in `transaction`, decoded; none when the company keeps none. */
const companyLedger = Effect.fn('FinanceStaffIndex.companyLedger')(function* companyLedger(
  transaction: ScopedTransactionExecutor,
  options: { readonly behind: boolean; readonly lock: boolean },
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return [];
  }
  const selected = transaction
    .select({
      revision: financeStates.revision,
      staffIndexedRevision: financeStates.staffIndexedRevision,
      state: financeStates.state,
    })
    .from(financeStates)
    .where(
      and(
        eq(financeStates.tenantId, tenantId),
        eq(financeStates.legalEntityId, legalEntityId),
        options.behind ? lt(financeStates.staffIndexedRevision, financeStates.revision) : undefined,
      ),
    )
    .limit(1);
  const rows = yield* (options.lock ? selected.for('update') : selected).pipe(Effect.mapError(unavailable));
  return yield* Effect.forEach(
    rows,
    (row) =>
      decodeFinanceState(row, transaction.scope).pipe(
        Effect.map((ledger) => ({ ...ledger, entries: ledgerEntries(ledger.state, legalEntityId, ledger.revision) })),
      ),
    { concurrency: 1 },
  );
});

/**
 * Brings one company's ledger that a worker saved since staff search last held it up to date: every invoice and
 * document is written at the ledger's revision, which staff search then holds.
 */
const catchUpCompany = Effect.fn('FinanceStaffIndex.catchUpCompany')(function* catchUpCompany(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) {
  const [ledger] = yield* companyLedger(transaction, { behind: true, lock: true });
  const { legalEntityId } = transaction.scope;
  if (ledger === undefined || legalEntityId === undefined) {
    return;
  }
  yield* writeLedger(transaction, scope, legalEntityId, String(ledger.revision), {
    documents: [...ledger.entries.documents.entries.values()],
    invoices: [...ledger.entries.invoices.entries.values()],
    removedDocuments: [],
    removedInvoices: [],
  });
  yield* transaction
    .update(financeStates)
    .set({ staffIndexedRevision: ledger.revision })
    .where(
      and(
        eq(financeStates.tenantId, transaction.scope.tenantId),
        eq(financeStates.legalEntityId, legalEntityId),
        eq(financeStates.revision, ledger.revision),
      ),
    )
    .pipe(Effect.mapError(unavailable));
});

/** The catch-up of every company of one tenant, each in its own short company transaction. */
const catchUpTenant = Effect.fn('FinanceStaffIndex.catchUpTenant')(function* catchUpTenant(tenantId: string) {
  const scope = yield* staffFirstBuildScope(invoiceStaffIndexUnit.moduleId, STAFF_PRINCIPAL, tenantId);
  const companies = yield* staffFirstBuildCompanies(scope);
  yield* Effect.forEach(
    companies,
    ({ legalEntityId }) => {
      const companyScope = { ...scope, legalEntityId };
      return staffFirstBuildTransaction(companyScope, (transaction) => catchUpCompany(transaction, companyScope));
    },
    { concurrency: 1, discard: true },
  );
});

/** One page of a company's ledger records after `after`, in id order. */
const ledgerPage = <Entry extends { readonly resourceId: string }>(
  transaction: ScopedTransactionExecutor,
  pick: (entries: LedgerEntries) => LedgerUnit<Entry>,
  after: string | undefined,
  limit: number,
) =>
  companyLedger(transaction, { behind: false, lock: false }).pipe(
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

/** The catch-up of ledgers a worker saved, for every tenant whose Finance state admits reads. */
const FinanceStaffCatchUpLive = staffFirstBuildSweep(invoiceStaffIndexUnit.moduleId, catchUpTenant);

/** Finance's staff search background work in its API host: the first builds and the worker catch-up. */
export const FinanceStaffBackgroundLive = Layer.mergeAll(
  InvoiceStaffFirstBuildLive,
  DocumentStaffFirstBuildLive,
  FinanceStaffCatchUpLive,
);
