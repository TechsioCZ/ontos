// Per-variant storefront details: parameters (Akros filters), image (any photo of the product's photo library, picked
// by its thumbnail, or a new upload), labels, unit, order minimum and package, quantity tiers, description, weight and
// the struck-through price. Its inputs are the fields of the variant's row in the Varianty tab's form.
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { FileUpload } from '@techsio/ui-kit/molecules/file-upload';
import { surfaceTileClassName } from '@app/admin-ui';
import { FormInput, Switch } from '@app/admin-ui/form-controls';
import { Option } from 'effect';
import type { ReactNode } from 'react';
import type { ProductId } from '@app/merchandise-storefront-contracts/merchandise-model';
import { mediaAssetIdOf } from '@app/merchandise-storefront-contracts/product-images';
import { useVariantPhotoUpload } from './product-image-gallery-draft.ts';
import { ACCEPTED_IMAGE_TYPES, MAX_SOURCE_IMAGE_BYTES } from './product-image-prepare.ts';
import { useImageSource } from './product-image-source.ts';
import { PriceTierRows } from './product-sales-terms.tsx';
import {
  erpOrderMultipleHelp,
  erpStepLabel,
  erpPackageHelp,
  erpMeasurementHelp,
  erpTiersHelp,
  erpUnitHelp,
  nextTierKey,
  orderModeOf,
  orderRulePreview,
  parseQuantityText,
  tiersAtMinimumNote,
  variantMinimumOf,
  variantOrderModeLockedOf,
  variantTiersShown,
} from './product-sales-terms-draft.ts';
import type { TierDraft } from './product-sales-terms-draft.ts';
import { variantsFields } from './product-variants-form.ts';
import type {
  CuttingDraft,
  VariantDetailDraft,
  VariantParameterDraft,
  VariantParameters,
  VariantTiers,
} from './product-variants-form.ts';

const flagFields = [
  ['isAction', 'Akce', variantsFields.rows.isAction],
  ['isNew', 'Novinka', variantsFields.rows.isNew],
  ['isRecommended', 'Doporučujeme', variantsFields.rows.isRecommended],
  ['isSale', 'Výprodej', variantsFields.rows.isSale],
] as const;

export interface VariantDetailEditorProps {
  readonly cuttingInvalid?: boolean;
  readonly disabled: boolean;
  /** The variant's draft as its row in the form has it. */
  readonly draft: VariantDetailDraft;
  readonly idPrefix: string;
  /** The product's photos (image refs): the gallery first, then the photo library the server keeps. */
  readonly images: readonly string[];
  /** The product's main photo, the first gallery image: the only one marked "Hlavní"; none with an empty gallery. */
  readonly mainImage: string | undefined;
  /** The parts of the draft no input types: the picked image, added or removed parameters and tier rows. */
  readonly onChange: (next: Partial<VariantDetailDraft>) => void;
  readonly productId: ProductId;
  readonly showCutting?: boolean;
  readonly vatRate: number | undefined;
}

/** The name under a photo's thumbnail: an imported photo's file name; an uploaded one has no name of its own. */
const photoCaptionOf = (image: string) => {
  if (Option.isSome(mediaAssetIdOf(image))) {
    return 'Nahraný obrázek';
  }
  const name = image.split('/').at(-1);
  return name === undefined || name === '' ? image : name;
};

/** One choice of the variant photo: a square tile, a caption under it, a primary ring around the chosen one. */
const ImageChoice = ({
  caption,
  children,
  disabled,
  onPick,
  selected,
}: {
  readonly caption: string;
  readonly children: ReactNode;
  readonly disabled: boolean;
  readonly onPick: () => void;
  readonly selected: boolean;
}) => (
  <li className="min-w-0">
    <Button
      aria-pressed={selected}
      className={`flex w-full flex-col items-stretch justify-start gap-50 rounded-lg p-50 text-left text-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed ${selected ? 'ring-2 ring-primary' : 'enabled:hover:bg-fill-hover'}`}
      composition
      data-testid="variant-image-choice"
      disabled={disabled}
      onClick={onPick}
      size="current"
      unstyled
    >
      <span
        className={`${surfaceTileClassName} relative flex aspect-square w-full items-center justify-center overflow-hidden`}
      >
        {children}
      </span>
      <span className="line-clamp-2 break-all" data-testid="variant-image-caption">
        {caption}
      </span>
    </Button>
  </li>
);

/** A photo of the product as a thumbnail the operator can recognise, marked "Hlavní" when it is the main photo. */
const VariantImageTile = ({
  disabled,
  image,
  main,
  onPick,
  productId,
  selected,
}: {
  readonly disabled: boolean;
  readonly image: string;
  readonly main: boolean;
  readonly onPick: () => void;
  readonly productId: ProductId;
  readonly selected: boolean;
}) => {
  const source = useImageSource(productId, image, 'thumbnail');
  return (
    <ImageChoice caption={photoCaptionOf(image)} disabled={disabled} onPick={onPick} selected={selected}>
      {source.status === 'ready' ? (
        <img alt="" className="size-full object-contain" loading="lazy" src={source.src} />
      ) : (
        <span className="p-100 text-center text-fg-secondary">
          {source.status === 'loading' ? 'Načítám náhled…' : 'Náhled není k dispozici'}
        </span>
      )}
      {main ? (
        <span className="absolute top-100 left-100">
          <Badge severity="info" size="sm">
            Hlavní
          </Badge>
        </span>
      ) : null}
    </ImageChoice>
  );
};

/** Uploads a new photo for the variant; the stored photo becomes the variant's image in the draft. */
const VariantPhotoUploadButton = ({
  name,
  onStored,
  productId,
}: {
  readonly name: string;
  readonly onStored: (image: string) => void;
  readonly productId: ProductId;
}) => {
  const { reject, start, upload } = useVariantPhotoUpload(productId, onStored);
  const uploading = upload.status === 'uploading';
  return (
    <div className="flex flex-col gap-50">
      <FileUpload
        accept={ACCEPTED_IMAGE_TYPES}
        acceptedFiles={[]}
        disabled={uploading}
        maxFiles={1}
        maxFileSize={MAX_SOURCE_IMAGE_BYTES}
        name={name}
        onFileAccept={({ files }) => {
          const [file] = files;
          if (file !== undefined) {
            start(file);
          }
        }}
        onFileReject={({ files }) => {
          const [rejected] = files;
          if (rejected !== undefined) {
            reject(rejected.file.name, rejected.errors);
          }
        }}
        size="sm"
      >
        <FileUpload.Trigger disabled={uploading} icon="icon-[mdi--image-plus-outline]">
          {uploading ? 'Nahrávám obrázek…' : 'Nahrát nový obrázek'}
        </FileUpload.Trigger>
        <FileUpload.HiddenInput />
      </FileUpload>
      {upload.status === 'failed' ? (
        <StatusText showIcon status="error">
          {upload.message}
        </StatusText>
      ) : null}
    </div>
  );
};

/** The row button that opens the detail editor of a variant; it turns red while the details hold the save back. */
export const VariantDetailsToggle = ({
  invalid,
  onToggle,
  open,
}: {
  readonly invalid: boolean;
  readonly onToggle: () => void;
  readonly open: boolean;
}) => (
  <Button
    appearance={invalid ? 'solid' : 'ghost'}
    onClick={onToggle}
    severity={invalid ? 'danger' : 'secondary'}
    size="sm"
    type="button"
  >
    {open ? 'Skrýt podrobnosti' : 'Podrobnosti'}
  </Button>
);

type ParameterText = Exclude<keyof VariantParameterDraft, 'key'>;

/** The input of one text of one parameter: it reads and writes that parameter of the row's parameters. */
const parameterPart = (key: number, text: ParameterText) => ({
  read: (parameters: VariantParameters) => parameters.find((parameter) => parameter.key === key)?.[text] ?? '',
  write: (parameters: VariantParameters, typed: string): VariantParameters =>
    parameters.map((parameter) => (parameter.key === key ? { ...parameter, [text]: typed } : parameter)),
});

const ParameterRows = ({
  disabled,
  draft,
  idPrefix,
  onChange,
}: Pick<VariantDetailEditorProps, 'disabled' | 'draft' | 'idPrefix' | 'onChange'>) => {
  const { t } = useModernI18n();
  let nextParameterKey = 0;
  for (const parameter of draft.parameters) {
    nextParameterKey = Math.max(nextParameterKey, parameter.key + 1);
  }
  return (
    <div className="flex flex-col gap-100">
      <h3 className="font-semibold text-sm">Parametry varianty (filtry v e-shopu)</h3>
      {draft.parameters.map((parameter, index) => (
        <div
          className="grid grid-cols-1 items-end gap-100 sm:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_minmax(0,1fr)_auto]"
          key={parameter.key}
        >
          <variantsFields.rows.parameters
            disabled={disabled}
            id={`${idPrefix}-param-label-${parameter.key}`}
            label={t('merchandise.ui.parameterName')}
            name={`${idPrefix}-param-label-${parameter.key}`}
            size="sm"
            {...parameterPart(parameter.key, 'label')}
          />
          <variantsFields.rows.parameters
            disabled={disabled}
            id={`${idPrefix}-param-value-${parameter.key}`}
            label={t('merchandise.ui.value')}
            name={`${idPrefix}-param-value-${parameter.key}`}
            size="sm"
            {...parameterPart(parameter.key, 'value')}
          />
          <variantsFields.rows.parameters
            disabled={disabled}
            id={`${idPrefix}-param-unit-${parameter.key}`}
            label={t('merchandise.ui.unit')}
            name={`${idPrefix}-param-unit-${parameter.key}`}
            size="sm"
            {...parameterPart(parameter.key, 'unit')}
          />
          {disabled ? null : (
            <Button
              appearance="ghost"
              aria-label={`Odebrat parametr ${index + 1}`}
              icon="icon-[mdi--delete-outline]"
              onClick={() => onChange({ parameters: draft.parameters.filter((entry) => entry.key !== parameter.key) })}
              severity="secondary"
              size="sm"
              type="button"
            />
          )}
        </div>
      ))}
      {disabled ? null : (
        <div>
          <Button
            appearance="outline"
            icon="icon-[mdi--plus]"
            onClick={() =>
              onChange({
                parameters: [...draft.parameters, { key: nextParameterKey, label: '', unit: '', value: '' }],
              })
            }
            severity="secondary"
            size="sm"
            type="button"
          >
            Přidat parametr
          </Button>
        </div>
      )}
    </div>
  );
};

const VariantImagePicker = ({
  disabled,
  draft,
  idPrefix,
  images,
  mainImage,
  onChange,
  productId,
}: Omit<VariantDetailEditorProps, 'vatRate'>) => {
  const imageChoices = draft.imageSrc !== '' && !images.includes(draft.imageSrc) ? [...images, draft.imageSrc] : images;
  return (
    <div className="flex flex-col gap-100 sm:col-span-2">
      <h3 className="font-semibold text-sm" id={`${idPrefix}-image-label`}>
        Obrázek varianty
      </h3>
      <ul
        aria-labelledby={`${idPrefix}-image-label`}
        className="grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-100"
      >
        <ImageChoice
          caption="Bez obrázku"
          disabled={disabled}
          onPick={() => onChange({ imageSrc: '' })}
          selected={draft.imageSrc === ''}
        >
          <span aria-hidden className="token-icon-image-unavailable size-300 text-fg-secondary" />
        </ImageChoice>
        {imageChoices.map((image) => (
          <VariantImageTile
            disabled={disabled}
            image={image}
            key={image}
            main={image === mainImage}
            onPick={() => onChange({ imageSrc: image })}
            productId={productId}
            selected={image === draft.imageSrc}
          />
        ))}
      </ul>
      {disabled ? null : (
        <VariantPhotoUploadButton
          name={`${idPrefix}-image-upload`}
          onStored={(image) => onChange({ imageSrc: image })}
          productId={productId}
        />
      )}
    </div>
  );
};

const VariantTierRows = ({
  disabled,
  draft,
  idPrefix,
  onChange,
  vatRate,
}: Pick<VariantDetailEditorProps, 'disabled' | 'draft' | 'idPrefix' | 'onChange' | 'vatRate'>) => {
  const minimum = parseQuantityText(draft.minimumQuantityText);
  const tiers = variantTiersShown(draft);
  const tiersNote = tiersAtMinimumNote(draft.tiers, tiers, variantMinimumOf(draft.minimumQuantityText));
  const shownOf = (value: VariantTiers) =>
    variantTiersShown({
      minimumQuantityText: draft.minimumQuantityText,
      tiers: value.rows,
      tiersMinimumText: value.minimumText,
    });
  // Typed rows are saved as typed, written for the minimum typed now (the one they were written for while it is invalid).
  const writtenFor = (current: string) =>
    variantMinimumOf(draft.minimumQuantityText) === null ? current : draft.minimumQuantityText;
  const edit = (value: VariantTiers, next: readonly TierDraft[]): VariantTiers => ({
    edited: true,
    minimumText: writtenFor(value.minimumText),
    rows: next,
  });
  const tiersHelp = draft.tiersFromErp === true ? erpTiersHelp : tiersNote;
  return (
    <div className="flex flex-col gap-100">
      <h3 className="font-semibold text-sm">Množstevní ceny varianty</h3>
      <PriceTierRows
        disabled={disabled || draft.tiersFromErp === true}
        edit={edit}
        field={variantsFields.rows.tiers}
        idPrefix={idPrefix}
        minimum={minimum ?? 1}
        onChange={(next) =>
          onChange({ tiers: next, tiersEdited: true, tiersMinimumText: writtenFor(draft.tiersMinimumText) })
        }
        shownOf={shownOf}
        tiers={tiers}
        vatRate={vatRate}
      />
      {tiersHelp === null ? null : <p className="text-fg-secondary text-xs">{tiersHelp}</p>}
      {draft.tiersFromErp !== true &&
      draft.tiers.length > 0 &&
      nextTierKey(draft.tiers) > 0 &&
      !draft.tiersEdited &&
      tiers === draft.tiers ? (
        <p className="text-fg-secondary text-xs">Při změně ceny varianty se množstevní ceny přepočítají.</p>
      ) : null}
    </div>
  );
};

const initialCutting: CuttingDraft = {
  enabled: false,
  firstCutFree: false,
  kerfMm: '0',
  minimumLengthMm: '',
  priceCzk: '',
  productionLengthMm: '',
  stepMm: '',
};

const cuttingFields = [
  ['productionLengthMm', 'Výrobní délka (mm)'],
  ['minimumLengthMm', 'Minimální délka dílu (mm)'],
  ['stepMm', 'Krok dělení (mm)'],
  ['kerfMm', 'Šířka prořezu (mm)'],
  ['priceCzk', 'Cena řezu bez DPH (Kč)'],
] as const;

const VariantCuttingFields = ({ cuttingInvalid, disabled, draft, idPrefix, onChange }: VariantDetailEditorProps) => {
  const cutting = draft.cutting ?? initialCutting;
  const patchCutting = (patch: Partial<CuttingDraft>) => onChange({ cutting: { ...cutting, ...patch } });
  return (
    <div className="flex flex-col gap-150">
      <Switch
        checked={cutting.enabled}
        disabled={disabled}
        name={`${idPrefix}-cutting`}
        onCheckedChange={(checked) => patchCutting({ enabled: checked })}
      >
        Nabízet dělení profilů
      </Switch>
      {cutting.enabled ? (
        <div className="grid gap-150 sm:grid-cols-2">
          {cuttingFields.map(([name, label]) => (
            <FormInput
              disabled={disabled}
              id={`${idPrefix}-cutting-${name}`}
              inputMode={name === 'priceCzk' ? 'decimal' : 'numeric'}
              key={name}
              label={label}
              name={`${idPrefix}-cutting-${name}`}
              onChange={(event) => patchCutting({ [name]: event.currentTarget.value })}
              required
              size="sm"
              value={cutting[name]}
            />
          ))}
          <Switch
            checked={cutting.firstCutFree}
            disabled={disabled}
            name={`${idPrefix}-free-cut`}
            onCheckedChange={(checked) => patchCutting({ firstCutFree: checked })}
          >
            První řez z každé tyče zdarma
          </Switch>
          <p className="text-fg-secondary text-sm sm:col-span-2">
            Po uložení potvrďte počet celých tyčí v záložce Skladové pohyby.
          </p>
          {cuttingInvalid === true ? (
            <StatusText className="sm:col-span-2" status="error">
              Vyplňte cenu a rozměry. Krok a minimum nesmí překročit výrobní délku, prořez je 0 až 25 mm.
            </StatusText>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

/** The detail editor of one variant; it renders inside the `Item` of the variant's row in the tab's form. */
export const VariantDetailEditor = (props: VariantDetailEditorProps) => {
  const { t } = useModernI18n();
  const { disabled, draft, idPrefix } = props;
  // The ERP's multiple or pack fixes the mode; the preview shows the rule the shopper meets as typed.
  const modeHelp = draft.sourceOrderMultiple === undefined ? erpPackageHelp : erpOrderMultipleHelp;
  const preview = orderRulePreview({
    minimum: variantMinimumOf(draft.minimumQuantityText),
    mode: orderModeOf(draft.orderQuantityMode),
    packageQuantity: parseQuantityText(draft.packageQuantityText),
    sourceOrderMultiple: draft.sourceOrderMultiple,
    unit: draft.unit,
  });
  return (
    <div className="flex flex-col gap-200 p-200">
      <ParameterRows {...props} />
      <div className="grid grid-cols-1 gap-200 sm:grid-cols-2">
        <VariantImagePicker {...props} />
        <div className="flex flex-wrap items-end gap-200">
          {flagFields.map(([flag, label, FlagField]) => (
            <FlagField disabled={disabled} key={flag} name={`${idPrefix}-${flag}`}>
              {label}
            </FlagField>
          ))}
        </div>
        <variantsFields.rows.minimumQuantityText
          disabled={disabled || draft.sourceOrderMultiple !== undefined}
          helpText={
            draft.sourceOrderMultiple === undefined
              ? t(
                  draft.orderQuantityMode === 'MINIMUM_MULTIPLE'
                    ? 'merchandise.quantity.minimumMultipleHelp'
                    : 'merchandise.quantity.legacyMinimumHelp',
                )
              : erpOrderMultipleHelp
          }
          id={`${idPrefix}-minimum`}
          inputMode="decimal"
          label={t('merchandise.ui.minimumOrderQuantity')}
          name={`${idPrefix}-minimum`}
          size="sm"
        />
        <div className="flex flex-col gap-100 sm:col-span-2">
          <variantsFields.rows.orderQuantityMode
            disabled={disabled || variantOrderModeLockedOf(draft)}
            {...(variantOrderModeLockedOf(draft) ? { helpText: modeHelp } : {})}
            items={[
              { label: t('merchandise.quantity.modeAny'), value: 'LEGACY_PACKAGES' },
              {
                label:
                  draft.sourceOrderMultiple === undefined
                    ? t('merchandise.quantity.modeMultiples')
                    : erpStepLabel(draft.sourceOrderMultiple, draft.unit),
                value: 'MINIMUM_MULTIPLE',
              },
            ]}
            label={t('merchandise.quantity.modeLabel')}
          />
          {preview === null ? null : <p className="text-fg-secondary text-sm">{preview}</p>}
        </div>
        <variantsFields.rows.packageQuantityText
          disabled={disabled || draft.packageFromErp === true}
          {...(draft.packageFromErp === true ? { helpText: erpPackageHelp } : {})}
          id={`${idPrefix}-package`}
          inputMode="decimal"
          label={t('merchandise.ui.unitsPerPack')}
          name={`${idPrefix}-package`}
          size="sm"
        />
        <variantsFields.rows.unit
          disabled={disabled || draft.unitFromErp === true}
          {...(draft.unitFromErp === true ? { helpText: erpUnitHelp } : {})}
          id={`${idPrefix}-unit`}
          label={t('merchandise.pages.products.fields.unit')}
          name={`${idPrefix}-unit`}
          size="sm"
        />
        <variantsFields.rows.sourceUnit
          disabled={disabled || draft.unitFromErp === true}
          helpText={
            draft.unitFromErp === true ? erpUnitHelp : 'Jednotka zobrazená v e-shopu, má přednost před jednotkou.'
          }
          id={`${idPrefix}-source-unit`}
          label={t('merchandise.ui.storefrontUnit')}
          name={`${idPrefix}-source-unit`}
          size="sm"
        />
        <variantsFields.rows.weightGramsText
          disabled={disabled || draft.weightFromErp === true}
          helpText={draft.weightFromErp === true ? erpMeasurementHelp : '0 nebo prázdné = neuvádět.'}
          id={`${idPrefix}-weight`}
          inputMode="decimal"
          label={t('merchandise.pages.products.fields.weightGrams')}
          name={`${idPrefix}-weight`}
          size="sm"
        />
        <variantsFields.rows.originalPriceText
          disabled={disabled}
          helpText="Prázdné = žádná."
          id={`${idPrefix}-original-price`}
          inputMode="decimal"
          label={t('merchandise.ui.originalGrossPriceCzk')}
          name={`${idPrefix}-original-price`}
          size="sm"
        />
      </div>
      <variantsFields.rows.description
        disabled={disabled}
        id={`${idPrefix}-description`}
        label={t('merchandise.ui.variantDescription')}
        maxLength={2000}
        name={`${idPrefix}-description`}
      />
      <VariantTierRows {...props} />
      {props.showCutting === true ? <VariantCuttingFields {...props} /> : null}
    </div>
  );
};
