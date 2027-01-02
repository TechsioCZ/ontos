// The form of one homepage section. Its values are the editor's draft, which the record draft owns.
import {
  Field,
  FormBuilder,
  FormReact,
  FormRoot,
  RadioField,
  ChoiceField,
  SwitchField,
  TextAreaField,
  TextField,
  makeCheckboxGroupField,
  unrenderedField,
  useAtomSubscribe,
} from '@app/core-runtime/ui/form';
import type { FieldChoice } from '@app/core-runtime/ui/form';
import type { RecordDraft } from '@app/admin-ui';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Effect } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import type { FC, ReactNode } from 'react';
import { jsx } from 'react/jsx-runtime';
import { browserAtomRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { useRecordForm } from '../../../../ui/record-form.ts';
import { ItemRowSchema, ParameterRowSchema, SectionDraftSchema } from './section-draft.ts';
import type { SectionDraft } from './section-draft.ts';

const { fields } = SectionDraftSchema;

const sectionForm = FormReact.make(
  FormBuilder.empty
    .addField('active', fields.active)
    .addField('brands', fields.brands)
    .addField('categoryIds', fields.categoryIds)
    .addField('currency', fields.currency)
    .addField('days', fields.days)
    .addField('domains', fields.domains)
    .addField('flags', fields.flags)
    .addField(Field.makeArrayField('items', ItemRowSchema))
    .addField('maximumCards', fields.maximumCards)
    .addField('maximumPrice', fields.maximumPrice)
    .addField('minimumPrice', fields.minimumPrice)
    .addField('minimumStock', fields.minimumStock)
    .addField('mode', fields.mode)
    .addField('name', fields.name)
    .addField('onSale', fields.onSale)
    .addField(Field.makeArrayField('parameters', ParameterRowSchema))
    .addField('period', fields.period)
    .addField('sort', fields.sort)
    .addField('validFromText', fields.validFromText)
    .addField('validUntilText', fields.validUntilText),
  {
    fields: {
      active: SwitchField,
      brands: TextAreaField,
      // Picked in a search combobox, which writes the draft.
      categoryIds: unrenderedField<readonly string[]>(),
      currency: ChoiceField,
      days: TextField,
      domains: makeCheckboxGroupField<string>(),
      flags: makeCheckboxGroupField<string>(),
      items: { position: TextField, productId: unrenderedField<string>(), variantId: unrenderedField<string>() },
      maximumCards: TextField,
      maximumPrice: TextField,
      minimumPrice: TextField,
      minimumStock: TextField,
      mode: RadioField,
      name: TextField,
      onSale: SwitchField,
      parameters: { key: unrenderedField<number>(), label: TextField, unit: TextField, values: TextField },
      period: ChoiceField,
      sort: ChoiceField,
      validFromText: TextField,
      validUntilText: TextField,
    },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);

interface GroupProps {
  readonly className: string;
  readonly items: readonly FieldChoice[];
  readonly legend: string;
  readonly legendClassName: string;
}
type InputProps = FormReact.ExtractExtraProps<typeof TextField>;
type SelectProps = FormReact.ExtractExtraProps<typeof ChoiceField>;
type SwitchProps = FormReact.ExtractExtraProps<typeof SwitchField>;
type RowItem = FC<{ readonly children: ReactNode; readonly index: number }>;

/** The inputs of the editor; they render inside `SectionForm`, a row's inside the row's `Item`. */
export const sectionFields: {
  readonly active: FC<SwitchProps>;
  readonly brands: FC<FormReact.ExtractExtraProps<typeof TextAreaField>>;
  readonly currency: FC<SelectProps>;
  readonly days: FC<InputProps>;
  readonly domains: FC<GroupProps>;
  readonly flags: FC<GroupProps>;
  readonly items: { readonly Item: RowItem; readonly position: FC<InputProps> };
  readonly maximumCards: FC<InputProps>;
  readonly maximumPrice: FC<InputProps>;
  readonly minimumPrice: FC<InputProps>;
  readonly minimumStock: FC<InputProps>;
  readonly mode: FC<FormReact.ExtractExtraProps<typeof RadioField>>;
  readonly name: FC<InputProps>;
  readonly onSale: FC<SwitchProps>;
  readonly parameters: {
    readonly Item: RowItem;
    readonly label: FC<InputProps>;
    readonly unit: FC<InputProps>;
    readonly values: FC<InputProps>;
  };
  readonly period: FC<SelectProps>;
  readonly sort: FC<SelectProps>;
  readonly validFromText: FC<InputProps>;
  readonly validUntilText: FC<InputProps>;
} = sectionForm;

const sameDraft = (draft: SectionDraft): SectionDraft => draft;

/** Keeps the form and the record's draft in step, and makes Enter in a field the Save button. */
export const useSectionForm = ({ draft, save, setDraft }: RecordDraft<SectionDraft>): void => {
  useRecordForm({ draft, draftOf: sameDraft, form: sectionForm, setDraft, valuesOf: sameDraft });
  useAtomSubscribe(
    sectionForm.submit,
    (result) => {
      if (AsyncResult.isSuccess(result) && !result.waiting) {
        save();
      }
    },
    { immediate: false },
  );
};

/** The editor's form, opening with `draft`. */
export const SectionForm = ({ children, draft }: { readonly children: ReactNode; readonly draft: SectionDraft }) => {
  const { t } = useModernI18n();
  return jsx(FormRoot, {
    children,
    className: 'flex flex-col gap-250 py-200',
    defaultValues: draft,
    form: sectionForm,
    translateMessage: t,
  });
};
