import { Effect, Match, Schema } from 'effect';
import type { FinanceCommand } from '../../shared/actions/apply-command.ts';
import { FinanceStateSchema } from '../../shared/apis/records.ts';
import type { FinanceState } from '../../shared/apis/records.ts';

/** A command sees only the records its invariants and staff projection depend on. */
const sections = {
  AttachDocument: ['invoices'],
  ConfirmAccountingExport: ['accountingExports'],
  ConfirmInvoice: ['invoices'],
  CreateAccountingExport: ['accountingExports', 'accountingSetup', 'invoices'],
  CreateInvoiceDraft: ['invoices'],
  CreateInvoiceFromOpportunity: ['invoices'],
  CreateRecurringTemplate: ['recurringTemplates'],
  DeleteBudgetLine: ['budgets'],
  DeletePlanItem: ['planItems'],
  GenerateRecurringInvoice: ['recurringTemplates', 'invoices'],
  HandOverAccountingExport: ['accountingExports', 'invoices'],
  MarkAccountingExportFailed: ['accountingExports'],
  MarkInvoicesPrepared: ['invoices'],
  RecordIncomingInvoice: ['documents', 'invoices'],
  RecordManualPayment: ['invoices'],
  RecordReminder: ['invoices'],
  ReturnInvoiceToDraft: ['invoices'],
  SetInvoiceDetails: ['invoices'],
  SetOpeningBalance: ['cashFlowOpening'],
  SetPaymentTerms: ['invoices'],
  SetPriorSettlement: ['invoices'],
  SetRecurringTemplateActive: ['recurringTemplates'],
  UpdateAccountingSetup: ['accountingSetup'],
  UpdateInvoiceDraft: ['documents', 'invoices'],
  UpsertBudgetLine: ['budgets'],
  UpsertPlanItem: ['planItems'],
  UpsertPriceListItem: ['priceList'],
  VoidInvoice: ['accountingExports', 'invoices'],
} as const satisfies Record<FinanceCommand['_tag'], readonly (keyof FinanceState)[]>;

export interface RecordSelection {
  readonly documentId?: string;
  readonly invoiceId?: string;
  readonly sections?: readonly (keyof FinanceState)[];
}
export const commandSelection = (command: FinanceCommand): RecordSelection => {
  const selected = sections[command._tag];
  return Match.value(command).pipe(
    Match.tag(
      'AttachDocument',
      'RecordManualPayment',
      'RecordReminder',
      'SetInvoiceDetails',
      'SetPaymentTerms',
      'ReturnInvoiceToDraft',
      ({ invoiceRef }) => ({ invoiceId: invoiceRef.resourceId, sections: selected }),
    ),
    Match.orElse(() => ({ sections: selected })),
  );
};

const collections = [
  'accountingExports',
  'budgets',
  'documents',
  'financialPlanEntries',
  'invoices',
  'manualPayments',
  'opportunitiesAwaitingVat',
  'opportunitiesLeftWon',
  'planItems',
  'priceList',
  'recurringTemplates',
  'reminders',
] as const;
type RecordItem = NonNullable<FinanceState[(typeof collections)[number]]>[number];
const keyOf = (item: RecordItem) => {
  if ('ref' in item) {
    return item.ref.resourceId;
  }
  return 'id' in item ? item.id : item.opportunityId;
};

/** Transitions are immutable: unchanged items retain their identity, even after a deletion shifts the array. */
export const recordChanges = Effect.fn('Finance.recordChanges')(function* recordChanges(
  before: FinanceState,
  after: FinanceState,
) {
  const put: Partial<
    Record<
      keyof FinanceState,
      readonly RecordItem[] | FinanceState['cashFlowOpening'] | FinanceState['accountingSetup']
    >
  > = {};
  const remove: Record<string, readonly string[]> = {};
  for (const name of collections) {
    const next: readonly RecordItem[] | undefined = after[name];
    if (next === undefined || next === before[name]) {
      continue;
    }
    const previous: readonly RecordItem[] = before[name] ?? [];
    const retained = new Set(previous);
    const ids = new Set(next.map(keyOf));
    const deleted = previous.flatMap((item) => {
      const id = keyOf(item);
      return ids.has(id) ? [] : [id];
    });
    if (deleted.length > 0) {
      remove[name] = deleted;
    }
    put[name] = next.filter((item) => !retained.has(item));
  }
  for (const name of ['accountingSetup', 'cashFlowOpening'] as const) {
    if (after[name] !== before[name]) {
      put[name] = after[name];
    }
  }
  const encoded = yield* Schema.encodeUnknownEffect(FinanceStateSchema)({
    financialPlanEntries: [],
    invoices: [],
    ...put,
  });
  return { put: Object.fromEntries(Object.entries(encoded).filter(([name]) => Object.hasOwn(put, name))), remove };
});
