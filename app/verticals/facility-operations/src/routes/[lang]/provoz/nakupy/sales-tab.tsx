import { langOf } from '../../../../ui/ops-agenda/ui-bits.tsx';
import { SalesInvoicePreparationDenied } from './sales-invoice-preparation-denied.ts';
import { SalesInvoiceVatUnresolved } from './sales-invoice-vat-unresolved.ts';
import { SalesInvoiceSnapshotMissing } from './sales-invoice-snapshot-missing.ts';
import type { IsoDate } from '../../../../../shared/domain/common.ts';
import { IsoDateSchema, optionalField } from '../../../../../shared/domain/common.ts';
// S06 prodej: nabídky zákazníkům → prodejní objednávky → dodání → vystavená faktura (návrh ve Financích).
// The customer is a party-registry counterparty; the invoice is created by Finance from a snapshot of the order lines
// and counterparty (CreateInvoiceDraft), so a later quote edit never changes an issued invoice.
import { listCustomers } from '../../../../ui/party-customers.ts';
import { makeReferenceGatewayCredentials } from '@app/shared-contracts';
import {
  DetailList,
  EmptyState,
  SaveBar,
  SectionCard,
  SidePanel,
  UnsavedChangesDialog,
  formatDate,
  requiredLabelFor,
  saveLabelsFor,
  surfaceTileClassName,
} from '@app/admin-ui';
import {
  Field,
  FormBuilder,
  FormReact,
  FormRoot,
  TemplateChoiceField,
  TextAreaField,
  TextField,
  useAtomSet,
} from '@app/core-runtime/ui/form';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import type { UseModernI18nReturn } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import type { BadgeProps } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Link } from '@techsio/ui-kit/atoms/link';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { Table } from '@techsio/ui-kit/organisms/table';
import { Effect, Option, Predicate, Random, Result, Schema } from 'effect';
import { useEffect, useRef, useState } from 'react';
import { canInvoiceSalesOrder, salesRemainder } from '../../../../../shared/commands/sales.ts';
import type {
  PurchasingState,
  SalesCustomer,
  SalesOrder,
  SalesQuote,
  SalesVatRate,
} from '../../../../../shared/domain/purchasing.ts';
import { salesTotals } from '../../../../../shared/domain/purchasing.ts';
import { ChangeHistory } from '../../../../ui/change-history.tsx';
import { executeApplyCommand as applyFinanceCommand } from '@app/finance-billing/clients/apply-command';
import { readFinance, readFinanceVatChoices } from '../../../../ui/finance-reads.ts';
import { salesLineVat } from './invoice-vat.ts';
import { useIncomingInvoiceLinks } from './finance-links.tsx';
import { invoiceOfSalesOrder, isOtherCustomerRefusal, issuedToOrderCustomer } from './sales-order-invoice.ts';
import { SalesInvoiceOtherCustomer } from './sales-invoice-other-customer.ts';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { quoteDraftOf } from './sales-quote-draft.ts';
import type { QuoteDraft } from './sales-quote-draft.ts';
import { useQuoteDraftSave } from './sales-quote-save.ts';
import { SalesCloseForm, SalesDeliverForm, SalesInvoiceForm } from './sales-order-forms.tsx';
import { nothingToSave, useEditGuard } from '../../../../ui/edit-guard.tsx';
import { FormSaveFooter, refusedOutcome, submitDone, useFormSave } from '../../../../ui/form-save.tsx';
import { useFormValues } from '../../../../ui/form-values.tsx';
import { addDays } from '../../../../ui/ops-agenda/deadlines.ts';
import {
  dateTimeIso,
  historyRows,
  failureKey,
  formatAmount,
  formatStamp,
  parseAmountMinor,
  parsePositiveInt,
  todayIso,
  usePurchasingT,
} from './purchasing-model.ts';
import type { RunCommand } from './purchasing-model.ts';

const quoteLabelKey = 'sales.columns.quote';
const cancelLabelKey = 'facility-operations.common.cancel';
const closeLabelKey = 'facility-operations.common.close';
const customerLabelKey = 'sales.fields.customer';
const linesLabelKey = 'sales.fields.lines';
const noteLabelKey = 'sales.fields.note';
const withVatKey = 'sales.withVat';
const closeActionKey = 'sales.actions.close';

const vatRates: readonly SalesVatRate[] = [21, 12, 10, 0];
type Variant = NonNullable<BadgeProps['severity']>;
const quoteVariant = {
  accepted: 'success',
  draft: 'neutral',
  rejected: 'danger',
  sent: 'info',
} as const satisfies Readonly<Record<SalesQuote['status'], Variant>>;
const orderVariant = {
  approved: 'info',
  cancelled: 'neutral',
  completed: 'success',
  draft: 'neutral',
  ordered: 'info',
  partially_delivered: 'warning',
} as const satisfies Readonly<Record<SalesOrder['status'], Variant>>;

// ── Customers (party registry) ───────────────────────────────────────────────────────────────────────────────────

const loadCustomers = Effect.fn('FacilityOperations.Purchasing.loadCustomers')(() =>
  listCustomers({ includeArchived: false }).pipe(Effect.timeout('12 seconds')),
);

type CustomersState =
  | { readonly status: 'loading' }
  | { readonly cause: Effect.Error<ReturnType<typeof loadCustomers>>; readonly status: 'failed' }
  | { readonly customers: readonly SalesCustomer[]; readonly status: 'ready' };

const useCustomers = (): CustomersState => {
  const [state, setState] = useState<CustomersState>({ status: 'loading' });
  useEffect(() => {
    let alive = true;
    void browserRuntime.runPromise(
      loadCustomers().pipe(
        Effect.match({
          onFailure: (cause): CustomersState => ({ cause, status: 'failed' }),
          onSuccess: (items): CustomersState => ({
            customers: items
              .flatMap((item): SalesCustomer[] =>
                item.displayName === null
                  ? []
                  : [
                      {
                        counterpartyId: item.counterpartyRef.resourceId,
                        name: item.displayName,
                        partyId: item.partyId,
                        tenantId: item.counterpartyRef.tenantId,
                      },
                    ],
              )
              .toSorted((left, right) => left.name.localeCompare(right.name, 'cs')),
            status: 'ready',
          }),
        }),
        Effect.tap((next) =>
          Effect.sync(() => {
            if (alive) {
              setState(next);
            }
          }),
        ),
      ),
    );
    return () => {
      alive = false;
    };
  }, []);
  return state;
};

// ── Lists ────────────────────────────────────────────────────────────────────────────────────────────────────────

export const SalesTab = ({
  canWrite,
  onNewQuote,
  onOpenOrder,
  onOpenQuote,
  state,
}: {
  readonly canWrite: boolean;
  readonly onNewQuote: () => void;
  readonly onOpenOrder: (id: string) => void;
  readonly onOpenQuote: (id: string) => void;
  readonly state: PurchasingState;
}) => {
  const k = usePurchasingT();
  const quotes = (state.salesQuotes ?? []).toSorted((left, right) => right.number.localeCompare(left.number));
  const orders = (state.salesOrders ?? []).toSorted((left, right) => right.number.localeCompare(left.number));
  const openOrders = orders.filter(
    (order) => order.status !== 'completed' && order.status !== 'cancelled' && salesRemainder(order).length > 0,
  );
  return (
    <div className="flex flex-col gap-250">
      <div className="flex flex-wrap items-start justify-between gap-150">
        <p className="max-w-[52rem] text-fg-secondary text-sm">{k('sales.intro')}</p>
        {canWrite && (
          <Button icon="icon-[mdi--file-document-edit-outline]" onClick={onNewQuote} severity="primary" size="sm">
            {k('sales.newQuote')}
          </Button>
        )}
      </div>
      <SectionCard title={k('sales.ordersTitle', { count: orders.length, open: openOrders.length })}>
        {orders.length === 0 ? (
          <EmptyState description={k('sales.noOrdersHint')} title={k('sales.noOrders')} />
        ) : (
          <div className="overflow-x-auto">
            <Table appearance="line" size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>{k('sales.columns.order')}</Table.ColumnHeader>
                  <Table.ColumnHeader>{k('sales.columns.status')}</Table.ColumnHeader>
                  <Table.ColumnHeader className="text-right">{k('sales.columns.delivered')}</Table.ColumnHeader>
                  <Table.ColumnHeader className="text-right">{k('sales.columns.total')}</Table.ColumnHeader>
                  <Table.ColumnHeader>{k(quoteLabelKey)}</Table.ColumnHeader>
                  <Table.ColumnHeader>{k('sales.columns.invoices')}</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {orders.map((order) => {
                  const ordered = order.lines.reduce((sum, line) => sum + line.quantity, 0);
                  const delivered = order.lines.reduce((sum, line) => sum + line.deliveredQuantity, 0);
                  return (
                    <Table.Row
                      className="cursor-pointer hover:bg-fill-hover"
                      key={order.id}
                      onClick={() => onOpenOrder(order.id)}
                    >
                      <Table.Cell>
                        <span className="flex min-w-48 flex-col">
                          <span className="font-medium tabular-nums">{order.number}</span>
                          <span className="text-fg-secondary text-xs">{order.customer.name}</span>
                        </span>
                      </Table.Cell>
                      <Table.Cell>
                        <Badge severity={orderVariant[order.status]} size="sm">
                          {k(`orderStatus.${order.status}`)}
                        </Badge>
                      </Table.Cell>
                      <Table.Cell className="text-right tabular-nums">{`${delivered} / ${ordered}`}</Table.Cell>
                      <Table.Cell className="whitespace-nowrap text-right tabular-nums">
                        {formatAmount(salesTotals(order.lines).baseMinor)}
                      </Table.Cell>
                      <Table.Cell className="tabular-nums">{order.quoteNumber ?? '—'}</Table.Cell>
                      <Table.Cell className="tabular-nums">
                        {order.invoices.length === 0
                          ? k('sales.noInvoice')
                          : order.invoices.map((invoice) => invoice.number).join(', ')}
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        )}
      </SectionCard>
      <SectionCard title={k('sales.quotesTitle', { count: quotes.length })}>
        {quotes.length === 0 ? (
          <EmptyState description={k('sales.noQuotesHint')} title={k('sales.noQuotes')} />
        ) : (
          <div className="overflow-x-auto">
            <Table appearance="line" size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>{k(quoteLabelKey)}</Table.ColumnHeader>
                  <Table.ColumnHeader>{k('sales.columns.status')}</Table.ColumnHeader>
                  <Table.ColumnHeader>{k('sales.columns.date')}</Table.ColumnHeader>
                  <Table.ColumnHeader>{k('sales.columns.validUntil')}</Table.ColumnHeader>
                  <Table.ColumnHeader className="text-right">{k('sales.columns.total')}</Table.ColumnHeader>
                  <Table.ColumnHeader>{k('sales.columns.order')}</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {quotes.map((quote) => (
                  <Table.Row
                    className="cursor-pointer hover:bg-fill-hover"
                    key={quote.id}
                    onClick={() => onOpenQuote(quote.id)}
                  >
                    <Table.Cell>
                      <span className="flex min-w-48 flex-col">
                        <span className="font-medium tabular-nums">{quote.number}</span>
                        <span className="text-fg-secondary text-xs">{quote.customer.name}</span>
                      </span>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge severity={quoteVariant[quote.status]} size="sm">
                        {k(`sales.quoteStatus.${quote.status}`)}
                      </Badge>
                    </Table.Cell>
                    <Table.Cell className="tabular-nums">{formatDate(quote.date)}</Table.Cell>
                    <Table.Cell className="tabular-nums">
                      {quote.validUntil === undefined ? '—' : formatDate(quote.validUntil)}
                    </Table.Cell>
                    <Table.Cell className="whitespace-nowrap text-right tabular-nums">
                      {formatAmount(salesTotals(quote.lines).baseMinor)}
                    </Table.Cell>
                    <Table.Cell className="tabular-nums">
                      {(state.salesOrders ?? []).find((order) => order.id === quote.salesOrderId)?.number ?? '—'}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
        )}
      </SectionCard>
    </div>
  );
};

// ── Quote form ───────────────────────────────────────────────────────────────────────────────────────────────────

/** One quote line as typed; the VAT rate is the picked choice and `key` tells the rows apart while lines come and go. */
const QuoteLineValuesSchema = Schema.Struct({
  description: Schema.String,
  key: Schema.String,
  price: Schema.String,
  quantity: Schema.String,
  vat: Schema.String,
});

/**
 * The quote panel's values. Uložit sends them through the form save (a new quote) or the draft save (an edit), so the
 * form only holds them and Enter sends nothing.
 */
const makeQuoteForm = () =>
  FormReact.make(
    FormBuilder.empty
      .addField('customerId', Schema.String)
      .addField('date', Schema.String)
      .addField(Field.makeArrayField('lines', QuoteLineValuesSchema))
      .addField('note', Schema.String)
      .addField('status', Schema.String)
      .addField('validUntil', Schema.String),
    {
      fields: {
        customerId: TemplateChoiceField,
        date: TextField,
        lines: {
          description: TextField,
          key: TextField,
          price: TextField,
          quantity: TextField,
          vat: TemplateChoiceField,
        },
        note: TextAreaField,
        status: TemplateChoiceField,
        validUntil: TextField,
      },
      onSubmit: () => Effect.void,
      runtime: browserAtomRuntime,
    },
  );

/** A new quote and the edit of one are separate forms, so the create panel never shares a quote's edit. */
const quoteCreateForm = makeQuoteForm();
const quoteEditForm = makeQuoteForm();
type QuoteForm = typeof quoteCreateForm;
type QuoteValues = QuoteForm['schema']['Encoded'];
type QuoteStatus = Extract<Parameters<RunCommand>[0], { readonly _tag: 'SalesQuoteCreate' }>['status'];
type QuoteLineValues = QuoteValues['lines'][number];

/** A new line, keyed after the rows already there. */
const newLineAfter = (lines: readonly QuoteLineValues[]): QuoteLineValues => ({
  description: '',
  key: String(Math.max(-1, ...lines.map((line) => Number(line.key))) + 1),
  price: '',
  quantity: '1',
  vat: '21',
});

/** The values the quote form shows for a draft and the status a new quote is saved with. */
const quoteValuesOf = (draft: QuoteDraft, status: QuoteStatus): QuoteValues => ({
  customerId: draft.customerId,
  date: draft.date,
  lines: draft.lines.map((line, index) => ({ ...line, key: String(index), vat: String(line.vat) })),
  note: draft.note,
  status,
  validUntil: draft.validUntil,
});

/** The picked VAT rate; a line without one of the rates is the rate a new line opens with. */
const vatRateOf = (picked: string): SalesVatRate => vatRates.find((rate) => String(rate) === picked) ?? 21;

/** The draft the quote form shows. */
const quoteDraftFrom = (values: QuoteValues): QuoteDraft => ({
  customerId: values.customerId,
  date: values.date,
  lines: values.lines.map((line) => ({
    description: line.description,
    price: line.price,
    quantity: line.quantity,
    vat: vatRateOf(line.vat),
  })),
  note: values.note,
  validUntil: values.validUntil,
});

const quoteStatusOf = (values: QuoteValues): QuoteStatus => (values.status === 'draft' ? 'draft' : 'sent');

interface ParsedSalesLine {
  readonly description: string;
  readonly quantity: number | undefined;
  readonly unitPriceMinor: number | undefined;
  readonly vatRate: SalesVatRate;
}

interface SubmitSalesQuoteDraftInput {
  readonly customerId: string;
  readonly customers: CustomersState;
  readonly date: string;
  readonly k: ReturnType<typeof usePurchasingT>;
  readonly note: string;
  readonly onSaved: (id: string) => void;
  readonly parsed: readonly ParsedSalesLine[];
  readonly quote: SalesQuote | undefined;
  readonly run: RunCommand;
  readonly setError: (value: string | undefined) => void;
  readonly t: UseModernI18nReturn['t'];
  readonly valid: boolean;
  readonly validUntil: IsoDate;
}
const submitSalesQuoteDraft = Effect.fn('FacilityOperations.Purchasing.submitSalesQuoteDraft')(
  function* submitSalesQuote(input: SubmitSalesQuoteDraftInput, status: 'draft' | 'sent') {
    const { customerId, customers, date, k, note, onSaved, parsed, quote, run, setError, t, valid, validUntil } = input;
    const customer =
      customers.status === 'ready'
        ? customers.customers.find((entry) => entry.counterpartyId === customerId)
        : undefined;
    if (customer === undefined || !valid || date === '') {
      setError(k('sales.form.required'));
      return 'failed' as const;
    }
    if (validUntil !== '' && validUntil < date) {
      setError(k('sales.form.validity'));
      return 'failed' as const;
    }
    setError(undefined);
    const fields = {
      customer,
      date,
      lines: parsed.map((line) => ({
        description: line.description,
        quantity: line.quantity ?? 1,
        unitPriceMinor: line.unitPriceMinor ?? 0,
        vatRate: line.vatRate,
      })),
      ...optionalField('validUntil', validUntil === '' ? undefined : validUntil),
      ...optionalField('note', note.trim() === '' ? undefined : note.trim()),
    };
    const outcome = yield* run(
      quote === undefined
        ? { _tag: 'SalesQuoteCreate', ...fields, status }
        : { _tag: 'SalesQuoteUpdate', ...fields, quoteId: quote.id },
    );
    if (!outcome.ok) {
      setError(t(failureKey(outcome.reason)));
      return refusedOutcome(outcome);
    }
    const savedId = outcome.result.entityIds[0] ?? quote?.id ?? '';
    return submitDone(() => onSaved(savedId));
  },
);

/** The lines of a quote being edited: description, quantity, unit price and VAT rate, with the running totals. */
const SalesQuoteLines = ({
  form,
  totals,
}: {
  readonly form: QuoteForm;
  readonly totals: ReturnType<typeof salesTotals> | undefined;
}) => {
  const k = usePurchasingT();
  const vatItems = vatRates.map((rate) => ({ label: `${rate} %`, value: String(rate) }));
  return (
    <fieldset className={`${surfaceTileClassName} flex flex-col gap-150 p-200`}>
      <legend className="px-50 font-semibold text-sm">{k(linesLabelKey)}</legend>
      <form.lines>
        {({ append, items, remove }) => (
          <>
            {items.map((line, index) => (
              <form.lines.Item index={index} key={line.key}>
                <div className="flex flex-col gap-100 border-border-secondary border-b pb-150">
                  <form.lines.description
                    id={`sales-line-${index}-description`}
                    label={k('sales.fields.description')}
                    placeholder={k('sales.form.descriptionPlaceholder')}
                  />
                  <div className="grid grid-cols-3 items-end gap-100">
                    <form.lines.quantity
                      id={`sales-line-${index}-quantity`}
                      inputMode="numeric"
                      label={k('sales.fields.quantity')}
                    />
                    <form.lines.price
                      id={`sales-line-${index}-price`}
                      inputMode="decimal"
                      label={k('sales.fields.unitPrice')}
                      placeholder="4 500"
                    />
                    <form.lines.vat items={vatItems} label={k('sales.fields.vat')} size="md" />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      appearance="ghost"
                      disabled={items.length === 1}
                      onClick={() => remove(index)}
                      severity="secondary"
                      size="sm"
                      type="button"
                    >
                      {k('sales.form.removeLine')}
                    </Button>
                  </div>
                </div>
              </form.lines.Item>
            ))}
            <div className="flex flex-wrap items-center justify-between gap-100">
              <Button
                appearance="outline"
                onClick={() => append(newLineAfter(items))}
                severity="secondary"
                size="sm"
                type="button"
              >
                {k('sales.form.addLine')}
              </Button>
              {totals !== undefined && (
                <span className="text-sm">
                  {k('sales.totals', { base: formatAmount(totals.baseMinor), total: formatAmount(totals.totalMinor) })}
                </span>
              )}
            </div>
          </>
        )}
      </form.lines>
    </fieldset>
  );
};

export const SalesQuoteFormPanel = ({
  onClose,
  onSaved,
  quote,
  run,
}: {
  readonly onClose: () => void;
  readonly onSaved: (quoteId: string) => void;
  readonly quote?: SalesQuote;
  readonly run: RunCommand;
}) => {
  const k = usePurchasingT();
  const { language, t } = useModernI18n();
  const customers = useCustomers();
  const form = quote === undefined ? quoteCreateForm : quoteEditForm;
  // A new quote is saved as sent unless the user keeps it as a draft (formerly two buttons, now one Uložit).
  const opened = quoteValuesOf(
    {
      ...quoteDraftOf(quote),
      date: quote?.date ?? todayIso(),
      validUntil: quote?.validUntil ?? addDays(todayIso(), 30),
    },
    'sent',
  );
  const shown = useFormValues(form, opened);
  const draftValue = quoteDraftFrom(shown.values);
  const status = quoteStatusOf(shown.values);
  const setValues = useAtomSet(form.setValues);
  const [error, setError] = useState<string>();

  const parsed = draftValue.lines.map((line) => ({
    description: line.description.trim(),
    quantity: parsePositiveInt(line.quantity),
    unitPriceMinor: parseAmountMinor(line.price),
    vatRate: line.vat,
  }));
  const valid = parsed.every(
    (line) => line.description !== '' && line.quantity !== undefined && line.unitPriceMinor !== undefined,
  );
  const totals = valid
    ? salesTotals(
        parsed.map((line) => ({
          quantity: line.quantity ?? 0,
          unitPriceMinor: line.unitPriceMinor ?? 0,
          vatRate: line.vatRate,
        })),
      )
    : undefined;

  const submit = () =>
    submitSalesQuoteDraft(
      {
        customerId: draftValue.customerId,
        customers,
        date: draftValue.date,
        k,
        note: draftValue.note,
        onSaved,
        parsed,
        quote,
        run,
        setError,
        t,
        valid,
        validUntil: draftValue.validUntil,
      },
      status,
    );

  /** The customer the draft is billed to; only a ready customer read can resolve one. */
  const customerOf = (value: QuoteDraft) =>
    customers.status === 'ready'
      ? customers.customers.find((entry) => entry.counterpartyId === value.customerId)
      : undefined;
  const record = useQuoteDraftSave({
    applyStored: (stored) => {
      setValues(quoteValuesOf(stored, status));
    },
    customerOf,
    draft: draftValue,
    quote,
    run,
  });
  // An edit of a stored quote saves through its record draft; a new quote is created on its own Uložit.
  const editing = quote !== undefined;
  const create = useFormSave({ open: !editing, submit, value: { draftValue, status } });
  const guard = useEditGuard(editing ? record : nothingToSave, record.discard);
  const labels = saveLabelsFor(language);
  const close = () => {
    guard.request(onClose);
  };
  const handleReloadLatest = record.reloadLatest;
  const handleSave = record.save;

  return (
    <>
      <SidePanel
        actions={
          <>
            {quote !== undefined && (
              <>
                <Button appearance="outline" onClick={close} severity="secondary">
                  {t('facility-operations.common.close')}
                </Button>
                <SaveBar
                  labels={labels}
                  onReloadLatest={handleReloadLatest}
                  onSave={handleSave}
                  status={record.status}
                />
              </>
            )}
            {quote === undefined && (
              <FormSaveFooter cancelLabel={t(cancelLabelKey)} error={error} form={create} onCancel={onClose} />
            )}
          </>
        }
        guard={editing ? guard : create.guard}
        onOpenChange={(open) => {
          if (!open) {
            onClose();
          }
        }}
        open
        resizeLabel={t(closeLabelKey)}
        size="xl"
        title={quote === undefined ? k('sales.newQuote') : k('sales.editQuote', { number: quote.number })}
      >
        <div className="flex flex-col gap-200 py-200">
          {error !== undefined && (
            <StatusText showIcon status="error">
              {error}
            </StatusText>
          )}
          {quote !== undefined && quote.salesOrderId !== undefined && (
            <StatusText showIcon status="default">
              {k('sales.form.copyNote')}
            </StatusText>
          )}
          <FormRoot
            className="flex flex-col gap-200"
            defaultValues={opened}
            form={form}
            key={quote?.id ?? 'new'}
            translateMessage={(message) => t(message)}
          >
            {shown.ready}
            {customers.status === 'ready' ? (
              <form.customerId
                items={customers.customers.map((entry) => ({ label: entry.name, value: entry.counterpartyId }))}
                label={k(customerLabelKey)}
                placeholder={k('sales.form.pickCustomer')}
                size="md"
              />
            ) : (
              <p className="text-fg-secondary text-sm">
                {k(customers.status === 'loading' ? 'sales.form.customersLoading' : 'sales.form.customersUnavailable')}
              </p>
            )}
            <div className="grid grid-cols-1 gap-200 sm:grid-cols-2">
              <form.date
                id="sales-quote-date"
                label={k('sales.fields.date')}
                required
                requiredLabel={requiredLabelFor(language)}
                type="date"
              />
              <form.validUntil id="sales-quote-valid" label={k('sales.fields.validUntil')} type="date" />
            </div>
            <SalesQuoteLines form={form} totals={totals} />
            <form.note id="sales-quote-note" label={k(noteLabelKey)} rows={2} />
            {quote === undefined && (
              <form.status
                items={(['sent', 'draft'] as const).map((value) => ({
                  label: k(`sales.quoteStatus.${value}`),
                  value,
                }))}
                label={k('sales.form.statusAfterSave')}
                size="md"
              />
            )}
          </FormRoot>
        </div>
      </SidePanel>
      <UnsavedChangesDialog labels={labels} prompt={guard.prompt} />
    </>
  );
};

/**
 * The quote form as the page opens it: a new quote, or the edit of `quoteId` resolved from the page's live state on
 * every render. The edit therefore takes each newer read, so "Načíst nejnovější" loads the version the newer revision
 * belongs to. A quote that is gone from the state closes the form.
 */
export const SalesQuoteEditPanel = ({
  onClose,
  onSaved,
  quoteId,
  run,
  state,
}: {
  readonly onClose: () => void;
  readonly onSaved: (quoteId: string) => void;
  readonly quoteId?: string;
  readonly run: RunCommand;
  readonly state: PurchasingState;
}) => {
  if (quoteId === undefined) {
    return <SalesQuoteFormPanel onClose={onClose} onSaved={onSaved} run={run} />;
  }
  const quote = (state.salesQuotes ?? []).find((entry) => entry.id === quoteId);
  return quote === undefined ? null : (
    <SalesQuoteFormPanel onClose={onClose} onSaved={onSaved} quote={quote} run={run} />
  );
};

// ── Detail panels ────────────────────────────────────────────────────────────────────────────────────────────────

const LinesTable = ({
  delivered,
  lines,
}: {
  readonly delivered?: boolean;
  readonly lines: SalesQuote['lines'] | SalesOrder['lines'];
}) => {
  const k = usePurchasingT();
  return (
    <div className="overflow-x-auto">
      <Table appearance="line" size="sm">
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeader>{k('sales.fields.description')}</Table.ColumnHeader>
            <Table.ColumnHeader className="text-right">{k('sales.fields.quantity')}</Table.ColumnHeader>
            {delivered === true && (
              <Table.ColumnHeader className="text-right">{k('sales.columns.deliveredShort')}</Table.ColumnHeader>
            )}
            <Table.ColumnHeader className="text-right">{k('sales.fields.unitPrice')}</Table.ColumnHeader>
            <Table.ColumnHeader className="text-right">{k('sales.fields.vat')}</Table.ColumnHeader>
            <Table.ColumnHeader className="text-right">{k('sales.columns.lineTotal')}</Table.ColumnHeader>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {lines.map((line) => (
            <Table.Row key={line.id}>
              <Table.Cell className="min-w-48 font-medium">{line.description}</Table.Cell>
              <Table.Cell className="text-right tabular-nums">{line.quantity}</Table.Cell>
              {delivered === true && (
                <Table.Cell className="text-right tabular-nums">
                  {'deliveredQuantity' in line ? line.deliveredQuantity : 0}
                </Table.Cell>
              )}
              <Table.Cell className="whitespace-nowrap text-right tabular-nums">
                {formatAmount(line.unitPriceMinor)}
              </Table.Cell>
              <Table.Cell className="whitespace-nowrap text-right tabular-nums">{`${line.vatRate} %`}</Table.Cell>
              <Table.Cell className="whitespace-nowrap text-right tabular-nums">
                {formatAmount(line.quantity * line.unitPriceMinor)}
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
    </div>
  );
};

interface SubmitSalesQuoteCommandInput {
  readonly k: ReturnType<typeof usePurchasingT>;
  readonly run: RunCommand;
  readonly setBusy: (value: boolean) => void;
  readonly t: UseModernI18nReturn['t'];
  readonly toast: ReturnType<typeof useToast>;
}
const submitSalesQuoteCommand = Effect.fn('FacilityOperations.Purchasing.submitSalesQuoteCommand')(
  function* applySalesQuoteCommand(
    input: SubmitSalesQuoteCommandInput,
    command: Parameters<RunCommand>[0],
    success: string,
    after?: (id: string | undefined) => void,
  ) {
    const { k, run, setBusy, t, toast } = input;
    setBusy(true);
    const outcome = yield* run(command);
    setBusy(false);
    toast.create(
      outcome.ok ? { title: k(success), type: 'success' } : { title: t(failureKey(outcome.reason)), type: 'error' },
    );
    if (outcome.ok) {
      after?.(outcome.result.entityIds[0]);
    }
  },
);

export const SalesQuotePanel = ({
  canWrite,
  onClose,
  onEdit,
  onOpenOrder,
  quoteId,
  run,
  state,
}: {
  readonly canWrite: boolean;
  readonly onClose: () => void;
  readonly onEdit: (quote: SalesQuote) => void;
  readonly onOpenOrder: (id: string) => void;
  readonly quoteId: string;
  readonly run: RunCommand;
  readonly state: PurchasingState;
}) => {
  const k = usePurchasingT();
  const { t } = useModernI18n();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const quote = (state.salesQuotes ?? []).find((entry) => entry.id === quoteId);
  if (quote === undefined) {
    return null;
  }
  const totals = salesTotals(quote.lines);
  const order = (state.salesOrders ?? []).find((entry) => entry.id === quote.salesOrderId);
  const act = (command: Parameters<RunCommand>[0], success: string, after?: (id: string | undefined) => void) =>
    submitSalesQuoteCommand({ k, run, setBusy, t, toast }, command, success, after);
  return (
    <SidePanel
      description={quote.customer.name}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
      resizeLabel={t(closeLabelKey)}
      size="xl"
      title={k('sales.quoteTitle', { number: quote.number })}
    >
      <div className="flex flex-col gap-250 py-200">
        <div className="flex flex-wrap items-center gap-150">
          <Badge severity={quoteVariant[quote.status]} size="sm">
            {k(`sales.quoteStatus.${quote.status}`)}
          </Badge>
          <span className="font-semibold text-lg tabular-nums">{formatAmount(totals.baseMinor)}</span>
          <span className="text-fg-secondary text-sm">{k(withVatKey, { total: formatAmount(totals.totalMinor) })}</span>
          <span className="flex-1" />
          {canWrite && quote.status !== 'rejected' && (
            <Button appearance="outline" disabled={busy} onClick={() => onEdit(quote)} severity="secondary" size="sm">
              {k('sales.actions.editQuote')}
            </Button>
          )}
          {canWrite && (quote.status === 'draft' || quote.status === 'sent') && (
            <>
              <Button
                appearance="outline"
                disabled={busy}
                onClick={() => {
                  browserRuntime.runFork(
                    act({ _tag: 'SalesQuoteReject', quoteId: quote.id }, 'sales.messages.rejected'),
                  );
                }}
                severity="secondary"
                size="sm"
              >
                {k('sales.actions.reject')}
              </Button>
              <Button
                isLoading={busy}
                onClick={() => {
                  browserRuntime.runFork(
                    act(
                      { _tag: 'SalesOrderCreateFromQuote', quoteId: quote.id },
                      'sales.messages.orderCreated',
                      (id) => {
                        if (id !== undefined) {
                          onOpenOrder(id);
                        }
                      },
                    ),
                  );
                }}
                severity="primary"
                size="sm"
              >
                {k('sales.actions.createOrder')}
              </Button>
            </>
          )}
          {order !== undefined && (
            <Button appearance="outline" onClick={() => onOpenOrder(order.id)} severity="secondary" size="sm">
              {k('sales.actions.openOrder', { number: order.number })}
            </Button>
          )}
        </div>
        <SectionCard title={k('sales.detail.info')}>
          <DetailList
            items={[
              { label: k(customerLabelKey), value: quote.customer.name },
              { label: k('sales.fields.date'), value: formatDate(quote.date) },
              {
                label: k('sales.fields.validUntil'),
                value: quote.validUntil === undefined ? '—' : formatDate(quote.validUntil),
              },
              ...(quote.note === undefined ? [] : [{ label: k(noteLabelKey), value: quote.note }]),
              { label: k('sales.detail.lastChange'), value: formatStamp(quote.updatedAt) },
            ]}
          />
        </SectionCard>
        <SectionCard title={k(linesLabelKey)}>
          <LinesTable lines={quote.lines} />
        </SectionCard>
        <SectionCard>
          <ChangeHistory entityId={quote.id} refreshKey={dateTimeIso(quote.updatedAt)} />
        </SectionCard>
      </div>
    </SidePanel>
  );
};

/**
 * The issued invoice draft of the order in Finance: the one Finance already holds for this order, or a new one from a
 * snapshot of the order. Finance keeps one invoice per billing part of an order, so a retry after a lost answer or a
 * failed link, from any tab, device or agent, gets the same invoice and never drafts a second one. One Finance holds
 * for another customer is refused: it is corrected in Finance, asking again would change nothing.
 */
const prepareSalesInvoice = Effect.fn('FacilityOperations.Purchasing.prepareSalesInvoice')(
  function* prepareSalesInvoice(input: IssueSalesInvoiceInput) {
    const { dueDate, issueDate, order } = input;
    if (!canInvoiceSalesOrder(order)) {
      return yield* new SalesInvoicePreparationDenied({ orderId: order.id });
    }
    const snapshot = yield* readFinance('facility-operations.sales-invoice.read');
    if (!snapshot.canWrite) {
      return yield* new SalesInvoicePreparationDenied({ orderId: order.id });
    }
    const existing = invoiceOfSalesOrder(snapshot.state.invoices, order);
    if (existing !== undefined) {
      return yield* issuedToOrderCustomer(existing, order)
        ? Effect.succeed(existing)
        : Effect.fail(new SalesInvoiceOtherCustomer({ orderId: order.id }));
    }
    const choices = yield* readFinanceVatChoices(issueDate);
    const lines = yield* Effect.forEach(
      order.lines,
      (line) =>
        salesLineVat({ choices, issueDate, vatRate: line.vatRate }).pipe(
          Option.match({
            onNone: () => Effect.fail(new SalesInvoiceVatUnresolved({ orderId: order.id })),
            onSome: (vat) =>
              Effect.succeed({
                description: line.description,
                quantity: line.quantity,
                unitPriceMinor: line.unitPriceMinor,
                ...vat,
              }),
          }),
        ),
      { concurrency: 1 },
    );
    const referenceCredentials = yield* makeReferenceGatewayCredentials(['party-registry']);
    const parts = yield* Effect.all([Random.nextInt, Random.nextInt, Random.nextInt], { concurrency: 1 });
    const idempotencyKey = `sales-invoice:${order.id}:${parts.join(':')}`;
    const quoteSuffix = order.quoteNumber === undefined ? '' : ` (nabídka ${order.quoteNumber})`;
    const result = yield* applyFinanceCommand(
      {
        command: {
          _tag: 'CreateInvoiceDraft',
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: order.customer.counterpartyId,
            resourceType: 'party.registry.counterparty',
            tenantId: order.customer.tenantId,
          },
          currency: 'CZK',
          direction: 'OUTGOING',
          dueDate,
          issueDate,
          lines,
          note: `Vystaveno z prodejní objednávky ${order.number}${quoteSuffix}.`,
          ...optionalField('partyId', order.customer.partyId),
          sourceOrder: { id: order.id, number: order.number },
          totalMinor: Math.max(1, salesTotals(order.lines).totalMinor),
        },
        expectedRevision: snapshot.revision,
      },
      'facility-operations.sales-invoice.create',
      { idempotencyKey, referenceCredentials },
    ).pipe(
      Effect.catchIf(isOtherCustomerRefusal, () => Effect.fail(new SalesInvoiceOtherCustomer({ orderId: order.id }))),
    );
    // No proposal intent is sent, so Finance answers with the stored invoice; anything else is not this order's draft.
    const invoice =
      Predicate.isTagged(result, 'ActionProposalAccepted') || result.invoice === undefined
        ? undefined
        : invoiceOfSalesOrder([result.invoice], order);
    if (invoice === undefined || !issuedToOrderCustomer(invoice, order)) {
      return yield* new SalesInvoiceSnapshotMissing({ orderId: order.id });
    }
    return yield* Effect.succeed(invoice);
  },
);

interface InvoiceIssueOutcome {
  readonly failure?:
    | Effect.Error<ReturnType<typeof prepareSalesInvoice>>
    | Extract<Effect.Success<ReturnType<RunCommand>>, { readonly ok: false }>;
  readonly number?: string;
  readonly ok: boolean;
  readonly reason?: 'customer' | 'link' | 'vat';
}
const isVatUnresolved = Schema.is(SalesInvoiceVatUnresolved);
const isOtherCustomer = Schema.is(SalesInvoiceOtherCustomer);
const invoiceNotCreated = (failure?: InvoiceIssueOutcome['failure']): InvoiceIssueOutcome => {
  if (failure === undefined) {
    return { ok: false };
  }
  if (isVatUnresolved(failure)) {
    return { failure, ok: false, reason: 'vat' };
  }
  if (isOtherCustomer(failure)) {
    return { failure, ok: false, reason: 'customer' };
  }
  return { failure, ok: false };
};

const SalesInvoiceDatesSchema = Schema.Struct({ dueDate: IsoDateSchema, issueDate: IsoDateSchema });
type SalesInvoiceDates = typeof SalesInvoiceDatesSchema.Type;

interface IssueSalesInvoiceInput extends SalesInvoiceDates {
  readonly busy: { current: boolean };
  /** Any attempt that did not end linked: Finance is read again, so the panel shows what Finance now holds. */
  readonly onFailed: () => void;
  readonly order: SalesOrder;
  readonly run: RunCommand;
}
const linkPreparedInvoice = Effect.fn('FacilityOperations.Purchasing.linkPreparedInvoice')(
  function* linkPreparedInvoice(input: IssueSalesInvoiceInput) {
    const { order, run } = input;
    const created = yield* prepareSalesInvoice(input).pipe(
      Effect.match({
        onFailure: (failure) => ({ failure, ok: false as const }),
        onSuccess: (invoice) => ({ invoice, ok: true as const }),
      }),
    );
    if (!created.ok) {
      return yield* Effect.succeed(invoiceNotCreated(created.failure));
    }
    const { invoice } = created;
    const number = invoice.number ?? invoice.documentNumber;
    const linked = yield* run({
      _tag: 'SalesOrderLinkInvoice',
      invoiceId: invoice.ref.resourceId,
      number,
      orderId: order.id,
      totalMinor: invoice.totalMinor,
    });
    if (!linked.ok) {
      return yield* Effect.succeed({ failure: linked, number, ok: false as const, reason: 'link' as const });
    }
    return yield* Effect.succeed({ number, ok: true as const });
  },
);

export const issueSalesInvoice = Effect.fn('FacilityOperations.Purchasing.issueSalesInvoice')(
  function* issueSalesInvoice(input: IssueSalesInvoiceInput) {
    if (input.busy.current) {
      return yield* Effect.succeed(invoiceNotCreated());
    }
    input.busy.current = true;
    return yield* linkPreparedInvoice(input).pipe(
      Effect.tap((outcome) => (outcome.ok ? Effect.void : Effect.sync(input.onFailed))),
      Effect.ensuring(
        Effect.sync(() => {
          input.busy.current = false;
        }),
      ),
    );
  },
);

const useIssueInvoice = (run: RunCommand, onFailed: () => void) => {
  const busy = useRef(false);
  return (order: SalesOrder, issueDate: string, dueDate: string) =>
    issueSalesInvoice({ busy, dueDate, issueDate, onFailed, order, run });
};

const OrderActionSchema = Schema.Literals(['deliver', 'close', 'invoice']);
type OrderAction = typeof OrderActionSchema.Type | undefined;

interface SubmitSalesOrderCommandInput {
  readonly k: ReturnType<typeof usePurchasingT>;
  readonly run: RunCommand;
  readonly setAction: (value: OrderAction) => void;
  readonly setBusy: (value: boolean) => void;
  readonly setError: (value: string | undefined) => void;
  readonly t: UseModernI18nReturn['t'];
  readonly toast: ReturnType<typeof useToast>;
}
const submitSalesOrderCommand = Effect.fn('FacilityOperations.Purchasing.submitSalesOrderCommand')(
  function* applySalesOrderCommand(
    input: SubmitSalesOrderCommandInput,
    command: Parameters<RunCommand>[0],
    success: string,
  ) {
    const { k, run, setAction, setBusy, setError, t, toast } = input;
    setBusy(true);
    setError(undefined);
    const outcome = yield* run(command);
    setBusy(false);
    if (!outcome.ok) {
      setError(t(failureKey(outcome.reason)));
      return;
    }
    toast.create({ title: k(success), type: 'success' });
    setAction(undefined);
  },
);

interface SalesOrderDetailsProps {
  readonly lang: string;
  readonly onOpenQuote: (id: string) => void;
  readonly order: SalesOrder;
}
const SalesOrderDetails = ({ lang, onOpenQuote, order }: SalesOrderDetailsProps) => {
  const k = usePurchasingT();
  const { t } = useModernI18n();
  const history = historyRows(order.history);
  return (
    <>
      <SectionCard title={k('sales.detail.info')}>
        <DetailList
          items={[
            { label: k(customerLabelKey), value: order.customer.name },
            {
              label: k(quoteLabelKey),
              value:
                order.quoteId === undefined ? (
                  '—'
                ) : (
                  <Button
                    className="underline underline-offset-2"
                    composition
                    onClick={() => {
                      if (order.quoteId !== undefined) {
                        onOpenQuote(order.quoteId);
                      }
                    }}
                    size="current"
                    unstyled
                  >
                    {order.quoteNumber ?? '—'}
                  </Button>
                ),
            },
            ...(order.note === undefined ? [] : [{ label: k(noteLabelKey), value: order.note }]),
            { label: k('sales.detail.lastChange'), value: formatStamp(order.updatedAt) },
          ]}
        />
      </SectionCard>
      <SectionCard title={k(linesLabelKey)}>
        <LinesTable delivered lines={order.lines} />
      </SectionCard>
      <SectionCard title={k('sales.columns.invoices')}>
        {order.invoices.length === 0 ? (
          <p className="text-fg-secondary text-sm">{k('sales.noInvoice')}</p>
        ) : (
          <ul className="flex flex-col gap-100 text-sm">
            {order.invoices.map((entry) => (
              <li className="flex flex-wrap items-center gap-150" key={entry.invoiceId}>
                <span className="font-medium tabular-nums">{entry.number}</span>
                {entry.totalMinor !== undefined && (
                  <span className="tabular-nums">{formatAmount(entry.totalMinor)}</span>
                )}
                <span className="text-fg-secondary text-xs">{formatStamp(entry.linkedAt)}</span>
                <Link
                  className="font-medium text-inherit underline underline-offset-2"
                  href={`/${lang}/finance?resourceId=${encodeURIComponent(entry.invoiceId)}`}
                  size="current"
                >
                  {k('sales.openInvoice')}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
      <SectionCard title={k('sales.detail.history')}>
        {Result.isFailure(history) ? (
          <StatusText showIcon status="error">
            {t('facility-operations.common.errors.unavailable')}
          </StatusText>
        ) : (
          <ol className="flex flex-col gap-100 border-border-primary border-l pl-200 text-sm">
            {history.success.map(({ entry, key }) => (
              <li className="flex flex-col" key={key}>
                <span className="flex flex-wrap items-center gap-100">
                  <Badge severity={orderVariant[entry.status]} size="sm">
                    {k(`orderStatus.${entry.status}`)}
                  </Badge>
                  <span className="font-medium">{k(`sales.event.${entry.event}`)}</span>
                  <span className="text-fg-secondary text-xs">{formatStamp(entry.at)}</span>
                </span>
                {entry.note !== undefined && <span className="text-fg-secondary text-xs">{entry.note}</span>}
              </li>
            ))}
          </ol>
        )}
      </SectionCard>
      <SectionCard>
        <ChangeHistory entityId={order.id} refreshKey={dateTimeIso(order.updatedAt)} />
      </SectionCard>
    </>
  );
};

const salesOrderCapabilities = (
  order: SalesOrder,
  finance: ReturnType<typeof useIncomingInvoiceLinks>,
  canWrite: boolean,
  remainingCount: number,
) => {
  const persisted = order.status !== 'draft' && order.status !== 'cancelled';
  const financeWritable = finance.status === 'ready' && finance.canWrite;
  const financeReadOnly = finance.status === 'ready' && !finance.canWrite;
  return {
    cancellable:
      (order.status === 'draft' || order.status === 'approved' || order.status === 'ordered') &&
      order.deliveries.length === 0,
    deliverable: (order.status === 'ordered' || order.status === 'partially_delivered') && remainingCount > 0,
    hasRemaining: remainingCount > 0 && persisted,
    // An order is invoiced in full once; where the action was, the person reads which invoice already covers it.
    invoiced: canWrite && financeWritable && persisted && order.invoices.length > 0,
    invoiceReadOnly: canWrite && financeReadOnly && persisted,
    invoiceWritable: canWrite && financeWritable && canInvoiceSalesOrder(order),
  };
};

/** The invoice Finance already holds for `order` that is not linked to it yet, if there is one. */
interface WaitingInvoice {
  readonly number: string;
  /** Issued to another customer than the order's: corrected in Finance, never linked from here. */
  readonly otherCustomer: boolean;
}
const waitingInvoiceOf = (
  order: SalesOrder,
  finance: ReturnType<typeof useIncomingInvoiceLinks>,
): WaitingInvoice | undefined => {
  const waiting =
    order.invoices.length === 0 && finance.status === 'ready'
      ? invoiceOfSalesOrder(finance.salesInvoices, order)
      : undefined;
  return waiting === undefined
    ? undefined
    : { number: waiting.number ?? waiting.documentNumber, otherCustomer: !issuedToOrderCustomer(waiting, order) };
};

/** Where the invoice action is, or was: an invoice still waiting for its link, the invoice that covers the order. */
const SalesInvoiceNotices = ({
  capabilities,
  formOpen,
  order,
  waiting,
}: {
  readonly capabilities: ReturnType<typeof salesOrderCapabilities>;
  readonly formOpen: boolean;
  readonly order: SalesOrder;
  readonly waiting: WaitingInvoice | undefined;
}) => {
  const k = usePurchasingT();
  return (
    <>
      {waiting !== undefined && !formOpen && (
        <StatusText showIcon status="warning">
          {k(waiting.otherCustomer ? 'sales.invoiceOtherCustomer' : 'sales.invoicePendingLink', {
            number: waiting.number,
          })}
        </StatusText>
      )}
      {capabilities.invoiced && (
        <p className="text-fg-secondary text-xs">
          {k('sales.invoiceAlreadyLinked', { numbers: order.invoices.map((entry) => entry.number).join(', ') })}
        </p>
      )}
      {capabilities.invoiceReadOnly && (
        <p className="text-fg-secondary text-xs" data-testid="sales-invoice-readonly">
          Fakturu k této objednávce vystaví účetní nebo vedení ve Financích. Vaše role má ve Financích jen čtení.
        </p>
      )}
    </>
  );
};

export const SalesOrderPanel = ({
  canWrite,
  onClose,
  onOpenQuote,
  orderId,
  run,
  state,
}: {
  readonly canWrite: boolean;
  readonly onClose: () => void;
  readonly onOpenQuote: (id: string) => void;
  readonly orderId: string;
  readonly run: RunCommand;
  readonly state: PurchasingState;
}) => {
  const k = usePurchasingT();
  const { language, t } = useModernI18n();
  const toast = useToast();
  const [financeRefresh, setFinanceRefresh] = useState(0);
  const issueInvoice = useIssueInvoice(run, () => setFinanceRefresh((value) => value + 1));
  // Finance decides who may create invoice drafts; read-only Finance roles get no invoice action at all.
  const finance = useIncomingInvoiceLinks(financeRefresh);
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<OrderAction>();
  const [error, setError] = useState<string>();
  const order = (state.salesOrders ?? []).find((entry) => entry.id === orderId);
  if (order === undefined) {
    return null;
  }
  const lang = langOf(language.slice(0, 2));
  const totals = salesTotals(order.lines);
  const remainder = salesRemainder(order);
  const done = (command: Parameters<RunCommand>[0], success: string) =>
    submitSalesOrderCommand({ k, run, setAction, setBusy, setError, t, toast }, command, success);
  const capabilities = salesOrderCapabilities(order, finance, canWrite, remainder.length);
  const waiting = waitingInvoiceOf(order, finance);
  const retainedNumber = waiting === undefined || waiting.otherCustomer ? undefined : waiting.number;
  return (
    <SidePanel
      description={order.customer.name}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
      resizeLabel={t(closeLabelKey)}
      size="xl"
      title={k('sales.orderTitle', { number: order.number })}
    >
      <div className="flex flex-col gap-250 py-200">
        <div className="flex flex-wrap items-center gap-150">
          <Badge severity={orderVariant[order.status]} size="sm">
            {k(`orderStatus.${order.status}`)}
          </Badge>
          <span className="font-semibold text-lg tabular-nums">{formatAmount(totals.baseMinor)}</span>
          <span className="text-fg-secondary text-sm">{k(withVatKey, { total: formatAmount(totals.totalMinor) })}</span>
          {capabilities.hasRemaining && (
            <Badge severity="warning" size="sm">
              {k('sales.remaining', { count: remainder.reduce((sum, entry) => sum + entry.remaining, 0) })}
            </Badge>
          )}
        </div>
        {error !== undefined && (
          <StatusText showIcon status="error">
            {error}
          </StatusText>
        )}
        {/* While a form is open its input is left only through its own Zrušit or Uložit. */}
        {canWrite && action === undefined && (
          <div className="flex flex-wrap gap-100">
            {order.status === 'draft' && (
              <Button
                disabled={busy}
                onClick={() => {
                  browserRuntime.runFork(
                    done(
                      { _tag: 'SalesOrderTransition', orderId: order.id, to: 'approved' },
                      'sales.messages.approved',
                    ),
                  );
                }}
                severity="primary"
                size="sm"
              >
                {k('sales.actions.approve')}
              </Button>
            )}
            {order.status === 'approved' && (
              <Button
                disabled={busy}
                onClick={() => {
                  browserRuntime.runFork(
                    done(
                      { _tag: 'SalesOrderTransition', orderId: order.id, to: 'ordered' },
                      'sales.messages.confirmed',
                    ),
                  );
                }}
                severity="primary"
                size="sm"
              >
                {k('sales.actions.confirm')}
              </Button>
            )}
            {capabilities.deliverable && (
              <Button
                appearance="outline"
                disabled={busy}
                onClick={() => setAction('deliver')}
                severity="secondary"
                size="sm"
              >
                {k('sales.actions.deliver')}
              </Button>
            )}
            {capabilities.invoiceWritable && (
              <Button
                appearance="outline"
                disabled={busy}
                onClick={() => setAction('invoice')}
                severity="secondary"
                size="sm"
              >
                {k('sales.actions.invoice')}
              </Button>
            )}
            {order.status === 'partially_delivered' && (
              <Button
                appearance="ghost"
                disabled={busy}
                onClick={() => setAction('close')}
                severity="secondary"
                size="sm"
              >
                {k(closeActionKey)}
              </Button>
            )}
            {capabilities.cancellable && (
              <Button
                appearance="ghost"
                disabled={busy}
                onClick={() => {
                  browserRuntime.runFork(
                    done(
                      { _tag: 'SalesOrderTransition', orderId: order.id, to: 'cancelled' },
                      'sales.messages.cancelled',
                    ),
                  );
                }}
                severity="secondary"
                size="sm"
              >
                {k('sales.actions.cancel')}
              </Button>
            )}
          </div>
        )}
        <SalesInvoiceNotices
          capabilities={capabilities}
          formOpen={action === 'invoice'}
          order={order}
          waiting={waiting}
        />
        {action === 'deliver' && (
          <SalesDeliverForm onDone={() => setAction(undefined)} order={order} remainder={remainder} run={run} />
        )}
        {action === 'close' && (
          <SalesCloseForm closeLabel={k(closeActionKey)} onDone={() => setAction(undefined)} order={order} run={run} />
        )}
        {action === 'invoice' && capabilities.invoiceWritable && (
          <SalesInvoiceForm
            issueInvoice={issueInvoice}
            onDone={() => setAction(undefined)}
            order={order}
            retainedNumber={retainedNumber}
            totalLabel={k(withVatKey, { total: formatAmount(totals.totalMinor) })}
          />
        )}
        <SalesOrderDetails lang={lang} onOpenQuote={onOpenQuote} order={order} />
      </div>
    </SidePanel>
  );
};
