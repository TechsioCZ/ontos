import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import type { UseModernI18nReturn } from '@modern-js/plugin-i18n/runtime';
import type { IsoDate } from '../../../../../shared/domain/common.ts';
// Real Finance draft; supplier and immutable line prices are copied from the purchase order.
import { SectionCard, requiredLabelFor } from '@app/admin-ui';
import {
  FormBuilder,
  FormReact,
  FormRoot,
  RuledTextField,
  TemplateChoiceField,
  TextField,
  useAtomSet,
  useAtomSubscribe,
} from '@app/core-runtime/ui/form';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Option, Random, Schema } from 'effect';
import { Atom } from 'effect/reactivity';
import { useEffect, useRef, useState } from 'react';
import type { PurchaseOrder, Supplier } from '../../../../../shared/domain/purchasing.ts';
import { executeApplyCommand as applyFinanceCommand } from '@app/finance-billing/clients/apply-command';
import { readFinance, readFinanceVatChoices } from '../../../../ui/finance-reads.ts';
import type { FinanceVatChoices } from '../../../../ui/finance-reads.ts';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { incomingVatOptions } from './invoice-vat.ts';
import type { InvoiceVat } from './invoice-vat.ts';
import { FormSaveFooter, submitDone, useFormSave } from '../../../../ui/form-save.tsx';
import { useFormValues } from '../../../../ui/form-values.tsx';
import { formatAmount, todayIso } from './purchasing-model.ts';
import { purchaseInvoiceCommandOf } from './purchase-invoice-command.ts';

const saveFailure = 'Návrh se nepodařilo uložit. Obnovte detail objednávky a ověřte, zda již návrh existuje.';

type VatRead =
  | { readonly choices: FinanceVatChoices; readonly on: string; readonly status: 'ready' }
  | {
      readonly cause: Effect.Error<ReturnType<typeof readFinanceVatChoices>>;
      readonly on: string;
      readonly status: 'unavailable';
    };
type Translate = UseModernI18nReturn['t'];
interface FieldHint {
  readonly helpText?: string;
  readonly validateStatus?: 'error';
}
const noHint: FieldHint = {};

/**
 * The values of the incoming invoice draft. Uložit sends them through the form save, so the form only holds them and
 * Enter sends nothing. The order panel shows one draft form at a time.
 */
const draftForm = FormReact.make(
  FormBuilder.empty
    .addField('documentNumber', Schema.String)
    .addField('dueDate', Schema.String)
    .addField('issueDate', Schema.String)
    .addField('vatKey', Schema.String),
  {
    fields: { documentNumber: RuledTextField, dueDate: TextField, issueDate: TextField, vatKey: TemplateChoiceField },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);

/** The draft opens issued and due today, with nothing typed or picked. */
const openedDraft = (): typeof draftForm.schema.Encoded => ({
  documentNumber: '',
  dueDate: todayIso(),
  issueDate: todayIso(),
  vatKey: '',
});

/** The typed issue date as a plain string, which changes only when the date does. */
const draftIssueDate = draftForm
  .getFieldAtoms(draftForm.fields.issueDate)
  .value.pipe(Atom.map(Option.getOrElse(() => '')));

/** What the VAT field says under itself: still reading, the read failed, or a choice is still missing. */
const vatHint = (input: {
  readonly issueDate: string;
  readonly missing: boolean;
  readonly read: VatRead | undefined;
  readonly t: Translate;
}): FieldHint => {
  const { issueDate, missing, read, t } = input;
  if (read?.status === 'unavailable') {
    return { helpText: t('facility-operations.ui.vat.unavailable'), validateStatus: 'error' };
  }
  if (issueDate !== '' && read === undefined) {
    return { helpText: t('facility-operations.ui.vat.loading') };
  }
  return missing ? { helpText: t('facility-operations.ui.selectVatRate'), validateStatus: 'error' } : noHint;
};
interface SubmitInvoiceDraftInput {
  readonly documentNumber: string;
  readonly dueDate: IsoDate;
  readonly issueDate: IsoDate;
  readonly lines: readonly ({
    readonly description: string;
    readonly quantity: number;
    readonly unitPriceMinor: number;
  } & InvoiceVat)[];
  readonly onCreated: () => void;
  readonly order: PurchaseOrder;
  readonly setError: (value: string | undefined) => void;
  readonly submitting: { current: boolean };
  readonly supplier: Supplier;
  readonly totalMinor: number;
  readonly vat: InvoiceVat | undefined;
}
const submitInvoiceDraft = Effect.fn('FacilityOperations.Purchasing.submitInvoiceDraft')(
  function* submitPurchaseInvoiceDraft(input: SubmitInvoiceDraftInput) {
    const {
      documentNumber,
      dueDate,
      issueDate,
      lines,
      onCreated,
      order,
      setError,
      submitting,
      supplier,
      totalMinor,
      vat,
    } = input;
    if (submitting.current) {
      return 'failed' as const;
    }
    if (vat === undefined || issueDate === '' || dueDate < issueDate) {
      setError('Vyberte sazbu DPH a zkontrolujte datum vystavení a splatnost.');
      return 'failed' as const;
    }
    const command = purchaseInvoiceCommandOf({
      documentNumber,
      dueDate,
      issueDate,
      lines,
      order,
      supplier,
      totalMinor,
    });
    if (Option.isNone(command)) {
      setError(saveFailure);
      return 'failed' as const;
    }
    submitting.current = true;
    setError(undefined);
    const result = yield* Effect.gen(function* createPurchaseInvoice() {
      const parts = yield* Effect.all([Random.nextInt, Random.nextInt, Random.nextInt], { concurrency: 1 });
      const idempotencyKey = `purchase-invoice:${parts.join(':')}`;
      const snapshot = yield* readFinance('facility-operations.invoice-draft.read');
      if (!snapshot.canWrite) {
        return { status: 'forbidden' as const };
      }
      yield* applyFinanceCommand(
        {
          command: command.value,
          expectedRevision: snapshot.revision,
        },
        'facility-operations.invoice-draft.create',
        { idempotencyKey },
      );
      return { status: 'created' as const };
    }).pipe(
      Effect.catchTag('ApplyCommandActionForbiddenProblem', (cause) =>
        Effect.succeed({ cause, status: 'forbidden' as const }),
      ),
      Effect.match({ onFailure: (cause) => ({ cause, status: 'failed' as const }), onSuccess: (outcome) => outcome }),
    );
    submitting.current = false;
    if (result.status === 'created') {
      return submitDone(onCreated);
    }
    if (result.status === 'forbidden') {
      setError('Návrh faktury může připravit jen účetní nebo vedení. Vaše role má ve Financích jen čtení.');
    } else {
      setError(saveFailure);
    }
    return 'failed' as const;
  },
);

export const InvoiceDraftForm = ({
  onCancel,
  onCreated,
  order,
  supplier,
}: {
  readonly onCancel: () => void;
  readonly onCreated: () => void;
  readonly order: PurchaseOrder;
  readonly supplier: Supplier;
}) => {
  const { language, t } = useModernI18n();
  const opened = openedDraft();
  const shown = useFormValues(draftForm, opened);
  const { documentNumber, dueDate, issueDate, vatKey } = shown.values;
  const setVatKey = useAtomSet(draftForm.getFieldAtoms(draftForm.fields.vatKey).setValue);
  // Another issue date has other VAT choices: the rate picked for the previous date is picked again.
  useAtomSubscribe(
    draftIssueDate,
    () => {
      if (shown.initialized) {
        setVatKey('');
      }
    },
    { immediate: false },
  );
  // The VAT choices Finance published for one issue date; a read for an older date is never shown for a newer one.
  const [vatRead, setVatRead] = useState<VatRead>();
  useEffect(() => {
    const controller = new AbortController();
    if (issueDate !== '') {
      void browserRuntime.runPromiseExit(
        readFinanceVatChoices(issueDate).pipe(
          Effect.match({
            onFailure: (cause) => setVatRead({ cause, on: issueDate, status: 'unavailable' }),
            onSuccess: (choices) => setVatRead({ choices, on: issueDate, status: 'ready' }),
          }),
        ),
        { signal: controller.signal },
      );
    }
    return () => controller.abort();
  }, [issueDate]);
  const currentRead = vatRead?.on === issueDate ? vatRead : undefined;
  const vatOptions = currentRead?.status === 'ready' ? incomingVatOptions(currentRead.choices) : [];
  const vat = vatOptions.find((candidate) => candidate.key === vatKey)?.vat;
  const submitting = useRef(false);
  const [error, setError] = useState<string>();
  const lines = order.lines.map((line) => ({
    description: line.description,
    quantity: line.quantity,
    unitPriceMinor: line.unitPriceMinor,
    ...(vat ?? { vatRate: 0 }),
  }));
  let totalMinor = 0;
  for (const line of lines) {
    const base = line.quantity * line.unitPriceMinor;
    totalMinor += base + Math.floor((base * line.vatRate + 50) / 100);
  }
  // The draft is created on Uložit only; the dates it opens with are not typed input.
  const form = useFormSave({
    isValid: (value) => value.documentNumber.trim() !== '' && vat !== undefined,
    submit: () =>
      submitInvoiceDraft({
        documentNumber,
        dueDate,
        issueDate,
        lines,
        onCreated,
        order,
        setError,
        submitting,
        supplier,
        totalMinor,
        vat,
      }),
    value: { documentNumber, dueDate, issueDate, vatKey },
  });
  // Uložit stays held back until both are filled in; the save bar then points at the fields that say what is missing.
  const missing = form.draft.status === 'invalid';
  const documentNumberMissing = missing && documentNumber.trim() === '';
  const vatFieldHint = vatHint({ issueDate, missing: missing && vat === undefined, read: currentRead, t });
  const requiredLabel = requiredLabelFor(language);
  return (
    <SectionCard title={t('facility-operations.ui.prepareIncomingInvoice')}>
      <p className="text-fg-secondary text-sm">
        Dodavatel {supplier.name} a řádky se převezmou jako samostatná kopie z {order.number}. Nejde o vystavený doklad
        dodavatele ani o zaúčtování.
      </p>
      {error !== undefined && (
        <StatusText showIcon status="error">
          {error}
        </StatusText>
      )}
      <FormRoot
        className="flex flex-col gap-200"
        defaultValues={opened}
        form={draftForm}
        key={order.id}
        translateMessage={(message) => t(message)}
      >
        {shown.ready}
        <draftForm.documentNumber
          id="draft-invoice-number"
          invalid={documentNumberMissing}
          label={t('facility-operations.ui.supplierDocumentNumber')}
          required
          requiredLabel={requiredLabel}
          {...(documentNumberMissing ? { helpText: t('facility-operations.ui.supplierDocumentNumberRequired') } : {})}
        />
        <div className="flex flex-col gap-100">
          {order.lines.map((line) => (
            <div className="rounded-md p-150 text-sm" key={line.id}>
              <span className="font-medium">{line.description}</span>
              <div>
                {line.quantity} × {formatAmount(line.unitPriceMinor)} bez DPH
              </div>
            </div>
          ))}
        </div>
        <div className="grid grid-cols-1 gap-200 sm:grid-cols-2">
          <draftForm.issueDate
            id="draft-invoice-issue"
            label={t('facility-operations.ui.issueDate')}
            required
            requiredLabel={requiredLabel}
            type="date"
          />
          <draftForm.dueDate
            id="draft-invoice-due"
            label={t('facility-operations.ui.dueDate')}
            required
            requiredLabel={requiredLabel}
            type="date"
          />
        </div>
        <draftForm.vatKey
          disabled={issueDate !== '' && currentRead === undefined}
          invalid={vatFieldHint.validateStatus === 'error'}
          items={vatOptions.map((option) => ({
            label: t(option.labelKey, { rate: option.vat.vatRate }),
            value: option.key,
          }))}
          label={t('facility-operations.ui.supplierDocumentVat')}
          placeholder={t('facility-operations.ui.selectVatRate')}
          {...(vatFieldHint.helpText === undefined ? {} : { helpText: vatFieldHint.helpText })}
        />
      </FormRoot>
      <p className="text-fg-secondary text-xs">
        Ceny objednávky se přebírají beze změny jako základ bez DPH. Zvolená sazba se použije pro všechny řádky; ověřte
        ji podle skutečného dokladu dodavatele.
      </p>
      {vat !== undefined && <p className="font-semibold text-sm">Celkem včetně DPH: {formatAmount(totalMinor)}</p>}
      <FormSaveFooter
        cancelLabel={t('facility-operations.common.cancel')}
        error={error}
        form={form}
        onCancel={onCancel}
      />
    </SectionCard>
  );
};
