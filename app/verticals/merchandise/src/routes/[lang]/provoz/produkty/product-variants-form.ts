// The form of the "Varianty a ceny" tab: one row per real variant (name, attributes, SKU, net price, active and the
// storefront details of its detail editor) and the search box of the list. Typing changes only this form; the tab's
// Save button sends it, so the form itself is never submitted.
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import {
  Field,
  FormBuilder,
  FormReact,
  FormRoot,
  NumberTextSchema,
  NumericField,
  RadioField,
  SwitchField,
  TextAreaField,
  TextField,
  TextLensField,
  unrenderedField,
  useAtomSet,
} from '@app/core-runtime/ui/form';
import type { TextLensProps } from '@app/core-runtime/ui/form';
import { Effect, Option, Schema } from 'effect';
import { Atom } from 'effect/reactivity';
import type { FC, ReactNode } from 'react';
import { jsx } from 'react/jsx-runtime';
import { VariantIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { OrderQuantityMode, VariantId } from '@app/merchandise-storefront-contracts/merchandise-model';
import { browserAtomRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { TierDraftSchema, orderModeOf, parseCzkText } from './product-sales-terms-draft.ts';
import type { TierDraft } from './product-sales-terms-draft.ts';

export interface VariantParameterDraft {
  readonly key: number;
  readonly label: string;
  readonly unit: string;
  readonly value: string;
}

export interface VariantFlagsDraft {
  readonly isAction: boolean;
  readonly isNew: boolean;
  readonly isRecommended: boolean;
  readonly isSale: boolean;
}

/** The detail fields of one variant draft, as typed. Empty text means "not set". */
const CuttingDraftSchema = Schema.Struct({
  enabled: Schema.Boolean,
  firstCutFree: Schema.Boolean,
  kerfMm: Schema.String,
  minimumLengthMm: Schema.String,
  priceCzk: Schema.String,
  productionLengthMm: Schema.String,
  stepMm: Schema.String,
});
export type CuttingDraft = typeof CuttingDraftSchema.Encoded;

export interface VariantDetailDraft {
  readonly cutting?: CuttingDraft | undefined;
  readonly description: string;
  readonly flags: VariantFlagsDraft;
  readonly imageSrc: string;
  readonly minimumQuantityText: string;
  readonly orderQuantityMode?: OrderQuantityMode;
  readonly originalPriceText: string;
  /** The ERP owns the pack (`sourcePackaging`): it is shown, never edited. */
  readonly packageFromErp?: boolean;
  readonly packageQuantityText: string;
  readonly parameters: readonly VariantParameterDraft[];
  /** The ERP owns the order rule (`sourceOrderMultiple`): the minimum is shown, never edited. */
  readonly sourceOrderMultiple?: number | undefined;
  readonly sourceUnit: string;
  readonly tiers: readonly TierDraft[];
  readonly tiersEdited: boolean;
  /** The ERP owns the tiers (`sourcePriceTiers`): they are shown, never edited. */
  readonly tiersFromErp?: boolean;
  /** The minimum `tiers` were written for: the rows follow a minimum changed since (`variantTiersShown`). */
  readonly tiersMinimumText: string;
  readonly unit: string;
  /** The ERP owns the unit (`sourceUnitOwned`): the unit and the storefront unit are shown, never edited. */
  readonly unitFromErp?: boolean;
  /** The ERP owns the weight (`sourceWeight`): it is shown, never edited. */
  readonly weightFromErp?: boolean;
  readonly weightGramsText: string;
}

/** One variant of the tab's draft: a stored variant (`id`) or a new one; `key` names its row. */
export interface VariantDraft extends VariantDetailDraft {
  readonly active: boolean;
  readonly attributes: string;
  readonly id?: VariantId;
  readonly key: string;
  readonly name: string;
  readonly priceText: string;
  readonly sku: string;
}

const VariantParametersSchema = Schema.Array(
  Schema.Struct({ key: Schema.Number, label: Schema.String, unit: Schema.String, value: Schema.String }),
);
export type VariantParameters = typeof VariantParametersSchema.Encoded;

/** A variant's tier rows: as typed, whether they were edited, and the minimum they were written for. */
const VariantTiersSchema = Schema.Struct({
  edited: Schema.Boolean,
  minimumText: Schema.String,
  rows: Schema.Array(TierDraftSchema),
});
export type VariantTiers = typeof VariantTiersSchema.Encoded;

const VariantRowSchema = Schema.Struct({
  active: Schema.Boolean,
  attributes: Schema.String,
  cutting: Schema.OptionFromUndefinedOr(CuttingDraftSchema),
  description: Schema.String,
  id: Schema.OptionFromUndefinedOr(VariantIdSchema),
  imageSrc: Schema.String,
  isAction: Schema.Boolean,
  isNew: Schema.Boolean,
  isRecommended: Schema.Boolean,
  isSale: Schema.Boolean,
  key: Schema.String,
  minimumQuantityText: Schema.String,
  name: Schema.String,
  orderQuantityMode: Schema.String,
  originalPriceText: Schema.String,
  packageFromErp: Schema.Boolean,
  packageQuantityText: Schema.String,
  parameters: VariantParametersSchema,
  price: NumberTextSchema,
  sku: Schema.String,
  sourceOrderMultiple: Schema.OptionFromUndefinedOr(Schema.Number),
  sourceUnit: Schema.String,
  tiers: VariantTiersSchema,
  tiersFromErp: Schema.Boolean,
  unit: Schema.String,
  unitFromErp: Schema.Boolean,
  weightFromErp: Schema.Boolean,
  weightGramsText: Schema.String,
});
export type VariantRow = typeof VariantRowSchema.Encoded;

const variantsForm = FormReact.make(
  FormBuilder.empty.addField(Field.makeArrayField('rows', VariantRowSchema)).addField('search', Schema.String),
  {
    fields: {
      rows: {
        active: SwitchField,
        attributes: TextField,
        cutting: unrenderedField<CuttingDraft | undefined>(),
        description: TextAreaField,
        // `id` names a stored variant, `key` the row; the image is picked by its thumbnail, which writes the row.
        id: unrenderedField<string | undefined>(),
        imageSrc: unrenderedField<string>(),
        isAction: SwitchField,
        isNew: SwitchField,
        isRecommended: SwitchField,
        isSale: SwitchField,
        key: unrenderedField<string>(),
        minimumQuantityText: TextField,
        name: TextField,
        orderQuantityMode: RadioField,
        originalPriceText: TextField,
        packageFromErp: unrenderedField<boolean>(),
        packageQuantityText: TextField,
        parameters: TextLensField<VariantParameters>,
        price: NumericField,
        sku: TextField,
        sourceOrderMultiple: unrenderedField<number | undefined>(),
        sourceUnit: TextField,
        tiers: TextLensField<VariantTiers>,
        tiersFromErp: unrenderedField<boolean>(),
        unit: TextField,
        unitFromErp: unrenderedField<boolean>(),
        weightFromErp: unrenderedField<boolean>(),
        weightGramsText: TextField,
      },
      search: TextField,
    },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);

export const variantRowOf = (draft: VariantDraft): VariantRow => ({
  active: draft.active,
  attributes: draft.attributes,
  cutting: draft.cutting,
  description: draft.description,
  id: draft.id,
  imageSrc: draft.imageSrc,
  isAction: draft.flags.isAction,
  isNew: draft.flags.isNew,
  isRecommended: draft.flags.isRecommended,
  isSale: draft.flags.isSale,
  key: draft.key,
  minimumQuantityText: draft.minimumQuantityText,
  name: draft.name,
  orderQuantityMode: orderModeOf(draft.orderQuantityMode),
  originalPriceText: draft.originalPriceText,
  packageFromErp: draft.packageFromErp === true,
  packageQuantityText: draft.packageQuantityText,
  parameters: draft.parameters,
  price: { number: (parseCzkText(draft.priceText) ?? Number.NaN) / 100, text: draft.priceText },
  sku: draft.sku,
  sourceOrderMultiple: draft.sourceOrderMultiple,
  sourceUnit: draft.sourceUnit,
  tiers: { edited: draft.tiersEdited, minimumText: draft.tiersMinimumText, rows: draft.tiers },
  tiersFromErp: draft.tiersFromErp === true,
  unit: draft.unit,
  unitFromErp: draft.unitFromErp === true,
  weightFromErp: draft.weightFromErp === true,
  weightGramsText: draft.weightGramsText,
});

export const variantDraftOf = (row: VariantRow): VariantDraft => {
  const draft: VariantDraft = {
    active: row.active,
    attributes: row.attributes,
    cutting: row.cutting,
    description: row.description,
    flags: { isAction: row.isAction, isNew: row.isNew, isRecommended: row.isRecommended, isSale: row.isSale },
    imageSrc: row.imageSrc,
    key: row.key,
    minimumQuantityText: row.minimumQuantityText,
    name: row.name,
    orderQuantityMode: orderModeOf(row.orderQuantityMode),
    originalPriceText: row.originalPriceText,
    packageFromErp: row.packageFromErp,
    packageQuantityText: row.packageQuantityText,
    parameters: row.parameters,
    priceText: row.price.text,
    sku: row.sku,
    sourceOrderMultiple: row.sourceOrderMultiple,
    sourceUnit: row.sourceUnit,
    tiers: row.tiers.rows,
    tiersEdited: row.tiers.edited,
    tiersFromErp: row.tiersFromErp,
    tiersMinimumText: row.tiers.minimumText,
    unit: row.unit,
    unitFromErp: row.unitFromErp,
    weightFromErp: row.weightFromErp,
    weightGramsText: row.weightGramsText,
  };
  // A new variant has no id; the draft then has no `id` key at all, as the server's drafts of new rows.
  return row.id === undefined ? draft : { ...draft, id: VariantIdSchema.make(row.id) };
};

/** The form's values for the drafts, with an empty search. */
export const variantValuesOf = (drafts: readonly VariantDraft[]) => ({ rows: drafts.map(variantRowOf), search: '' });

/** The variants as the form has them; none before it is initialized. */
export const variantDrafts = variantsForm.values.pipe(
  Atom.map(Option.map((values): readonly VariantDraft[] => values.rows.map(variantDraftOf))),
);
export const variantSearch = variantsForm.values.pipe(
  Atom.map(Option.match({ onNone: () => '', onSome: (values) => values.search })),
);

type InputProps = FormReact.ExtractExtraProps<typeof TextField>;
type TextareaProps = FormReact.ExtractExtraProps<typeof TextAreaField>;
type NumericProps = FormReact.ExtractExtraProps<typeof NumericField>;
type SwitchProps = FormReact.ExtractExtraProps<typeof SwitchField>;
type RadioProps = FormReact.ExtractExtraProps<typeof RadioField>;

/**
 * The inputs of the tab: the list's search box and the inputs of a variant's row, which render inside the row's
 * `Item` (the row `index` of the variants the inputs inside it edit).
 */
export const variantsFields: {
  readonly rows: {
    readonly active: FC<SwitchProps>;
    readonly attributes: FC<InputProps>;
    readonly description: FC<TextareaProps>;
    readonly isAction: FC<SwitchProps>;
    readonly isNew: FC<SwitchProps>;
    readonly isRecommended: FC<SwitchProps>;
    readonly isSale: FC<SwitchProps>;
    readonly Item: FC<{ readonly children: ReactNode; readonly index: number }>;
    readonly minimumQuantityText: FC<InputProps>;
    readonly name: FC<InputProps>;
    readonly orderQuantityMode: FC<RadioProps>;
    readonly originalPriceText: FC<InputProps>;
    readonly packageQuantityText: FC<InputProps>;
    readonly parameters: FC<TextLensProps<VariantParameters>>;
    readonly price: FC<NumericProps>;
    readonly sku: FC<InputProps>;
    readonly sourceUnit: FC<InputProps>;
    readonly tiers: FC<TextLensProps<VariantTiers>>;
    readonly unit: FC<InputProps>;
    readonly weightGramsText: FC<InputProps>;
  };
  readonly search: FC<InputProps>;
} = variantsForm;

/*
 * An update of a field from the form's current values. A field's own `setValue` takes values only: it is an effect
 * function that runs again with its last argument, so a function given to it would be applied more than once.
 */
const rowsUpdate = Atom.writable(
  (get) => get(variantsForm.values),
  (ctx, change: { readonly update: (current: readonly VariantRow[]) => readonly VariantRow[] }) => {
    const values = ctx.get(variantsForm.values);
    if (Option.isSome(values)) {
      ctx.set(variantsForm.setValues, { ...values.value, rows: change.update(values.value.rows) });
    }
  },
);
const searchAtoms = variantsForm.getFieldAtoms(variantsForm.fields.search);

/** Writes the variant rows: a typed detail no input holds, an added variant, a draft put back. */
export const useUpdateVariantRows = (): ((
  update: (current: readonly VariantRow[]) => readonly VariantRow[],
) => void) => {
  const set = useAtomSet(rowsUpdate);
  return (update) => set({ update });
};
export const useSetVariantSearch = (): ((search: string) => void) => useAtomSet(searchAtoms.setValue);

/** The tab's form, opening with `drafts`. Whatever reads the form's values renders inside it. */
export const VariantsForm = ({
  children,
  className,
  drafts,
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly drafts: readonly VariantDraft[];
}) => {
  const { t } = useModernI18n();
  return jsx(FormRoot, {
    children,
    className,
    defaultValues: variantValuesOf(drafts),
    form: variantsForm,
    translateMessage: t,
  });
};
