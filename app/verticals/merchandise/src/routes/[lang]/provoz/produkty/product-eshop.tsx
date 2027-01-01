import {
  isStockQuantity,
  MAX_QUANTITY,
  MIN_STOCK_QUANTITY,
} from '@app/merchandise-storefront-contracts/order-quantity';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
// E-shop product administration: real variants (SKU, price, stock, active), publication and availability.
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Table } from '@techsio/ui-kit/organisms/table';
import { SelectTemplate } from '@app/admin-ui/select-template';
import { selectItem } from '../../../../ui/select-item.ts';
import { formatDateTime, formatMoney, ScrollRegion, SectionCard } from '@app/admin-ui';
import {
  FormBuilder,
  FormReact,
  FormRoot,
  NumberTextSchema,
  NumericField,
  unrenderedField,
  useAtomSet,
  useAtomSubscribe,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import {
  claimKeptDraft,
  isKeptDraftCurrent,
  keepDraftOnReload,
  keptDraft,
  observeKeptDraft,
  persistKeptDraft,
} from '@app/shared-contracts';
import { DateTime, Effect, Option, Schema } from 'effect';
import { Atom } from 'effect/reactivity';
import { useEffect, useRef, useState } from 'react';
import { RecordStockMovementPayloadSchema } from '../../../../../shared/actions/record-stock-movement.ts';
import type { ProductRecord } from '../../../../../shared/apis/records.ts';
import type {
  Availability,
  ProfileCutting,
  ProductVariant,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  ProfileCuttingSchema,
  VariantIdSchema,
  grossUnitPriceMinor,
  isRealVariant,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { MONEY_FORMAT, QUANTITY_FORMAT, moneyInputText } from '../../../../form-number.ts';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { canReleaseStockSave, productVersionOf, runStockProjection } from './products-api.ts';
import type { CommandOutcome } from './products-api.ts';
import type { SymmyStockResult, SymmyStockSave } from './symmy-write-through.ts';
import {
  changedStockDraft,
  checkpointedStockCommand,
  pendingStockCommand,
  stockCheckpointFailed,
  writeThroughSymmyVariant,
} from './symmy-write-through.ts';
import { fieldVerdict } from './product-form-validation.ts';
import { formatDelta } from './products-format.ts';
import { useCommandFailure } from './product-form-labels.ts';
import { useCommandInputGuard } from './command-input-guard.tsx';
import { ManualReasonSchema } from './product-movement-draft.ts';
import type { ManualReason } from './product-movement-draft.ts';
import { ProductTabSaveBar, useProductTabSave } from './product-tab-save.tsx';
import { mergeKeyedDrafts } from './product-draft-merge.ts';
import type { ProductVariantDestination } from './product-variant-destination.ts';
import { DEFAULT_TAX_CLASSIFICATION, classificationChoice, useTaxLabels } from './product-tax-classification.ts';
import type { CompanyVat } from './product-tax-classification.ts';
import { priceHistoryRows } from './product-price-history.ts';
import { VariantDetailEditor, VariantDetailsToggle } from './product-variant-editor.tsx';
import {
  VariantsForm,
  variantsFields,
  useUpdateVariantRows,
  useSetVariantSearch,
  variantDraftOf,
  variantDrafts,
  variantRowOf,
  variantSearch,
} from './product-variants-form.ts';
import type { CuttingDraft, VariantDetailDraft, VariantDraft } from './product-variants-form.ts';
import {
  czkText,
  orderModeOf,
  parseCzkText,
  parseQuantityText,
  priceTiersOf,
  tierDraftsOf,
  tierRowsInvalid,
  variantOrderModeOf,
  variantTiersShown,
} from './product-sales-terms-draft.ts';

const availabilityPresentation = {
  IN_STOCK: { label: 'Skladem', variant: 'success' },
  LOW_STOCK: { label: 'Poslední kusy', variant: 'warning' },
  OUT_OF_STOCK: { label: 'Nedostupné', variant: 'danger' },
  UNKNOWN: { label: 'Nelze ověřit', variant: 'neutral' },
} as const satisfies Readonly<
  Record<Availability, { readonly label: string; readonly variant: 'danger' | 'neutral' | 'success' | 'warning' }>
>;

export const AvailabilityBadge = ({ value }: { readonly value: Availability | undefined }) => {
  const presentation = availabilityPresentation[value ?? 'UNKNOWN'];
  return (
    <Badge severity={presentation.variant} size="sm">
      {presentation.label}
    </Badge>
  );
};

const parseCzk = (text: string): number | null => {
  const normalized = text.replaceAll(/\s/gu, '').replace(',', '.');
  if (normalized === '') {
    return null;
  }
  const value = Number(normalized);
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) : null;
};

/**
 * The Catalog variant a staff price or stock change of this variant is written to first (Pricing, Inventory): a variant
 * the ERP connector Symmy imported or linked by SKU. Other variants, also of the same product, save as ordinary ones.
 */
const symmyVariantTarget = (product: ProductRecord, variantId: string | undefined) => {
  const catalogVariantId = (product.variants ?? []).find(
    (variant) => variant.id !== undefined && variant.id === variantId,
  )?.catalogVariantId;
  return product.importedVia !== 'symmy' ||
    product.catalogProductId === undefined ||
    catalogVariantId === undefined ||
    catalogVariantId === ''
    ? undefined
    : { catalogProductId: product.catalogProductId, catalogVariantId };
};

/** A product Symmy created (not a shop product linked by SKU): the ERP owns its variant list, so none is added here. */
const variantsOwnedBySymmy = (product: ProductRecord) =>
  product.importedVia === 'symmy' && product.id.startsWith('symmy-');

const EMPTY_VARIANT_DETAILS: VariantDetailDraft = {
  description: '',
  flags: { isAction: false, isNew: false, isRecommended: false, isSale: false },
  imageSrc: '',
  minimumQuantityText: '',
  orderQuantityMode: 'LEGACY_PACKAGES',
  originalPriceText: '',
  packageFromErp: false,
  packageQuantityText: '',
  parameters: [],
  sourceUnit: '',
  tiers: [],
  tiersEdited: false,
  tiersFromErp: false,
  tiersMinimumText: '',
  unit: '',
  unitFromErp: false,
  weightFromErp: false,
  weightGramsText: '',
};

const optionalText = (value: number | undefined): string => (value === undefined ? '' : String(value));

const cuttingDraftOf = (cutting: ProfileCutting | undefined): CuttingDraft | undefined =>
  cutting === undefined
    ? undefined
    : {
        enabled: cutting.enabled,
        firstCutFree: cutting.freeCutsPerBar === 1,
        kerfMm: String(cutting.kerfMm),
        minimumLengthMm: String(cutting.minimumLengthMm),
        priceCzk: czkText(cutting.cuttingNetMinorPerCut),
        productionLengthMm: String(cutting.productionLengthMm),
        stepMm: String(cutting.stepMm),
      };

const cuttingOfDraft = (draft: CuttingDraft | undefined): ProfileCutting | undefined => {
  if (draft === undefined) {
    return undefined;
  }
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(ProfileCuttingSchema)({
      cuttingNetMinorPerCut: parseCzkText(draft.priceCzk),
      enabled: draft.enabled,
      freeCutsPerBar: draft.firstCutFree ? 1 : 0,
      kerfMm: parseQuantityText(draft.kerfMm) ?? (draft.kerfMm.trim() === '0' ? 0 : null),
      minimumLengthMm: parseQuantityText(draft.minimumLengthMm),
      productionLengthMm: parseQuantityText(draft.productionLengthMm),
      stepMm: parseQuantityText(draft.stepMm),
    }),
  );
};

const variantDetailsOf = (variant: ProductVariant): VariantDetailDraft => ({
  cutting: cuttingDraftOf(variant.cutting),
  description: variant.description ?? '',
  flags: {
    isAction: variant.isAction === true,
    isNew: variant.isNew === true,
    isRecommended: variant.isRecommended === true,
    isSale: variant.isSale === true,
  },
  imageSrc: variant.imageSrc ?? '',
  minimumQuantityText: optionalText(variant.minimumQuantity),
  orderQuantityMode: orderModeOf(variant.orderQuantityMode),
  originalPriceText:
    variant.originalPriceMinor === undefined || variant.originalPriceMinor === 0
      ? ''
      : czkText(variant.originalPriceMinor),
  packageFromErp: variant.sourcePackaging === true,
  packageQuantityText: optionalText(variant.packageQuantity),
  parameters: (variant.parameters ?? []).map((parameter, index) => ({ ...parameter, key: index })),
  sourceOrderMultiple: variant.sourceOrderMultiple,
  sourceUnit: variant.sourceUnit ?? '',
  tiers: tierDraftsOf(variant.priceTiers),
  tiersEdited: false,
  tiersFromErp: variant.sourcePriceTiers === true,
  tiersMinimumText: optionalText(variant.minimumQuantity),
  unit: variant.unit ?? '',
  unitFromErp: variant.sourceUnitOwned === true,
  weightFromErp: variant.sourceWeight === true,
  weightGramsText: variant.weightGrams === undefined || variant.weightGrams === 0 ? '' : String(variant.weightGrams),
});

const variantDraftsOf = (product: ProductRecord): readonly VariantDraft[] => {
  const drafts: VariantDraft[] = [];
  for (const variant of product.variants ?? []) {
    if (isRealVariant(variant)) {
      drafts.push({
        ...variantDetailsOf(variant),
        active: variant.active !== false,
        attributes: variant.attributes,
        id: variant.id,
        key: variant.id,
        name: variant.name,
        priceText: moneyInputText(variant.priceMinor / 100),
        sku: variant.sku ?? '',
      });
    }
  }
  return drafts;
};

export interface PanelProps {
  readonly active?: boolean;
  readonly canConfigureCutting?: boolean | undefined;
  readonly canMoveStock?: boolean;
  readonly canWrite: boolean;
  /** Product photos: every staff writer curates them, also where catalog data stays with administrators. */
  readonly canWriteImages?: boolean;
  readonly onArchived?: () => void;
  readonly onCommitted: (message: string) => void;
  readonly onReload: () => void;
  readonly product: ProductRecord;
  readonly revision: number;
  readonly storefrontOrigin?: string;
  readonly variantDestination?: ProductVariantDestination | undefined;
}

const sameMovement = Schema.toEquivalence(RecordStockMovementPayloadSchema.fields.command);
const staleMovement = 'Stav skladového pohybu se změnil. Otevřete formulář znovu a zkontrolujte původní pohyb.';
type MovementReason = ManualReason;
const reasonLabels = {
  ADJUSTMENT: 'Korekce (inventura)',
  ISSUE: 'Výdej',
  RECEIPT: 'Příjem',
} as const satisfies Readonly<Record<MovementReason, string>>;
const movementReasons = Object.keys(reasonLabels).filter(
  (value): value is MovementReason => value === 'ADJUSTMENT' || value === 'ISSUE' || value === 'RECEIPT',
);
const variantMovementDelta = (reason: MovementReason, quantity: number) => {
  if (reason === 'ISSUE') {
    return -Math.abs(quantity);
  }
  return reason === 'RECEIPT' ? Math.abs(quantity) : quantity;
};

/**
 * The stock movement of one variant being typed. Its button records it; Enter in a field does not, so the form itself
 * is never submitted. The variant and the reason are picked in selects that write the form's fields.
 */
const stockForm = FormReact.make(
  FormBuilder.empty
    .addField('quantity', NumberTextSchema)
    .addField('reason', ManualReasonSchema)
    .addField('variantId', Schema.OptionFromUndefinedOr(VariantIdSchema)),
  {
    fields: {
      quantity: NumericField,
      reason: unrenderedField<MovementReason>(),
      variantId: unrenderedField<string | undefined>(),
    },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);
type StockValues = typeof stockForm.schema.Encoded;

/** An empty movement: a receipt of 10 of the first variant. */
const stockValuesOf = (variantId: string | undefined): StockValues => ({
  quantity: { number: 10, text: '10' },
  reason: 'RECEIPT',
  variantId,
});
const stockQuantityText = stockForm.values.pipe(
  Atom.map(Option.match({ onNone: () => '10', onSome: (values) => values.quantity.text })),
);
const stockReasonField = stockForm.getFieldAtoms(stockForm.fields.reason);
const stockVariantField = stockForm.getFieldAtoms(stockForm.fields.variantId);

const variantMovementCommand = (
  productId: ProductRecord['id'],
  variant: NonNullable<ProductRecord['variantRecords']>[number],
  reason: MovementReason,
  quantity: number,
  originalNote: string | undefined,
) => ({
  _tag: 'RecordStockMovement' as const,
  delta: variantMovementDelta(reason, quantity),
  // The label is generated, not staff input. Preserve it if the variant has since been renamed.
  note: originalNote ?? `Varianta ${variant.name}`,
  productId,
  reason,
  variantId: variant.id,
});

const VariantStockFields = ({ onCommitted, onReload, product, revision }: PanelProps) => {
  const { t } = useModernI18n();
  const failure = useCommandFailure();
  const variants = product.variantRecords ?? [];
  const firstVariant = variants[0]?.id;
  const keepKey = `merchandise:variant-stock:${product.id}`;
  const [submission, setSubmission] = useState(() => ({
    busy: false,
    cursor: observeKeptDraft({ key: keepKey, pathname: globalThis.location?.pathname ?? '' }),
    restored: keptDraft<{ stockSave: SymmyStockSave }>(keepKey)?.stockSave,
  }));
  const { busy, cursor, restored } = submission;
  const setBusy = (next: boolean) => setSubmission((current) => ({ ...current, busy: next }));
  const stockSave = useRef<SymmyStockSave>(restored ?? {});
  const {
    quantity: typedQuantity,
    reason,
    variantId,
  } = Option.getOrElse(useAtomValue(stockForm.values), () => stockValuesOf(firstVariant));
  const quantityText = typedQuantity.text;
  const typed = variantId !== firstVariant || reason !== 'RECEIPT' || quantityText !== '10';
  const [error, setError] = useState<string | null>(null);
  const variant = variants.find((entry) => entry.id === variantId);
  const quantity = Number(quantityText.replaceAll(/\s/gu, '').replace(',', '.'));
  useEffect(
    () =>
      keepDraftOnReload(keepKey, () => {
        const saved = stockSave.current;
        const hasDraft = typed || saved.movement !== undefined || saved.projection !== undefined;
        if (hasDraft && !isKeptDraftCurrent(cursor)) {
          setError(staleMovement);
          return false;
        }
        const original = checkpointedStockCommand(saved);
        if (
          original !== undefined &&
          (variant === undefined ||
            !sameMovement(original, variantMovementCommand(product.id, variant, reason, quantity, original.note)))
        ) {
          setError(changedStockDraft);
          return false;
        }
        return hasDraft ? { stockSave: saved, values: { quantity: typedQuantity, reason, variantId } } : undefined;
      }),
    [cursor, keepKey, product.id, quantity, reason, typed, typedQuantity, variant, variantId],
  );
  const setValues = useAtomSet(stockForm.setValues);
  const setReason = useAtomSet(stockReasonField.setValue);
  const setVariantId = useAtomSet(stockVariantField.setValue);
  const [done, setDone] = useState<string | null>(null);
  // A refused quantity is marked on its field until it is typed again.
  const [quantityRefused, setQuantityRefused] = useState(false);
  useAtomSubscribe(stockQuantityText, () => setQuantityRefused(false), { immediate: false });
  const clear = () => {
    setValues(stockValuesOf(firstVariant));
    setQuantityRefused(false);
  };
  // The movement keeps its own button; leaving with a half-filled one asks before the input is lost.
  const { dialog } = useCommandInputGuard(typed, clear);
  const quantityValid = isStockQuantity(quantity) && (reason === 'ADJUSTMENT' || quantity > 0);
  const quantityError = t(
    reason === 'ADJUSTMENT'
      ? 'merchandise.pages.products.validation.delta'
      : 'merchandise.pages.products.validation.quantity',
  );

  const submit = (form: HTMLFormElement | null) => {
    if (!quantityValid || variant === undefined || busy) {
      setQuantityRefused(!quantityValid);
      return;
    }
    const pending = pendingStockCommand(stockSave.current);
    const command = variantMovementCommand(product.id, variant, reason, quantity, pending?.note);
    const { delta, note } = command;
    if (pending !== undefined && !sameMovement(command, pending)) {
      setError('Nejprve dokončete ověření původního skladového pohybu.');
      return;
    }
    const checkpoint = claimKeptDraft(cursor);
    if (checkpoint === undefined) {
      setError(staleMovement);
      return;
    }
    const persist = () =>
      persistKeptDraft(checkpoint, () => ({
        stockSave: stockSave.current,
        values: { quantity: typedQuantity, reason, variantId },
      }));
    setBusy(true);
    setError(null);
    setDone(null);
    const refused = (outcome: Extract<CommandOutcome, { readonly ok: false }>) => {
      if (outcome.reason === 'stock-checkpoint-failed') {
        setError(stockCheckpointFailed);
        return;
      }
      setError(
        outcome.reason === 'rejected'
          ? 'Sklad varianty nesmí klesnout pod nulu.'
          : failure(outcome.reason, onReload, outcome.proposal),
      );
    };
    const record = (stock?: SymmyStockResult) =>
      runStockProjection(
        stockSave.current,
        command,
        revision,
        variant.stockOnHand,
        product.stockOnHand,
        stock?.after,
        (outcome) => {
          setBusy(false);
          if (canReleaseStockSave(stockSave.current, outcome)) {
            if (!persistKeptDraft(checkpoint)) {
              setError(stockCheckpointFailed);
              return;
            }
            stockSave.current = {};
          }
          if (!outcome.ok) {
            refused(outcome);
            return;
          }
          // The form atoms are shared. A late receipt must not reset another mount's input.
          if (form?.isConnected === true) {
            clear();
          }
          const message = `Pohyb zapsán: ${variant.name} ${formatDelta(delta)} ks${
            stock === undefined ? '' : `, stav ve skladu ERP je nyní ${stock.after} ks`
          }.`;
          setDone(message);
          onCommitted(message);
        },
        persist,
      );
    const { projection } = stockSave.current;
    if (
      projection !== undefined &&
      (projection.revisionRejected !== true || stockSave.current.movement === undefined)
    ) {
      record();
      return;
    }
    const target = symmyVariantTarget(product, variant.id);
    if (target === undefined) {
      if (stockSave.current.movement !== undefined && stockSave.current.movement.rejected !== true) {
        setBusy(false);
        setError('Nejprve dokončete ověření původního skladového pohybu.');
        return;
      }
      // The new Merchandise checkpoint replaces any definitively rejected owner movement atomically.
      stockSave.current = {};
      record();
      return;
    }
    // A variant from Symmy: the movement is applied to Inventory's CURRENT on-hand first (never to this row's figure,
    // which can lag behind the ERP); when that fails nothing is recorded here. The projection preserves the staff
    // movement and aligns Merchandise with the confirmed owner balance.
    stockSave.current.command = command;
    void browserRuntime.runPromise(
      writeThroughSymmyVariant({
        ...target,
        merchandiseOnHand: variant.stockOnHand,
        merchandiseTotalOnHand: product.stockOnHand,
        persistStock: persist,
        reason: note,
        stockDelta: delta,
        stockSave: stockSave.current,
      }).pipe(
        Effect.match({
          onFailure: (message) => {
            setBusy(false);
            setError(stockSave.current.movement?.rejected === true && !persist() ? stockCheckpointFailed : message);
          },
          onSuccess: ({ stock }) => {
            if (stock === undefined) {
              setBusy(false);
              setError('Sklad nepotvrdil stav pozice.');
              return;
            }
            record(stock);
          },
        }),
      ),
    );
  };

  return (
    <SectionCard title={t('merchandise.ui.variantStockMovement')}>
      <div className="grid grid-cols-1 items-end gap-200 sm:grid-cols-[minmax(0,1fr)_12rem_8rem_auto]">
        <SelectTemplate
          items={variants.map((entry) => selectItem(entry.id, `${entry.name} (${entry.stockOnHand} ks)`))}
          label={t('merchandise.ui.variant')}
          name="stockVariant"
          onValueChange={(details) => {
            const [next] = details.value;
            setVariantId(variants.find((entry) => entry.id === next)?.id);
          }}
          placeholder={t('merchandise.ui.selectVariant')}
          size="sm"
          value={variantId === undefined ? [] : [variantId]}
        />
        <SelectTemplate
          items={movementReasons.map((value) => selectItem(value, reasonLabels[value]))}
          label={t('merchandise.ui.movementType')}
          name="stockReason"
          onValueChange={(details) => {
            const next = movementReasons.find((value) => value === details.value[0]);
            if (next !== undefined) {
              setReason(next);
            }
          }}
          placeholder={t('merchandise.ui.type')}
          size="sm"
          value={[reason]}
        />
        <stockForm.quantity
          clampValueOnBlur={false}
          formatOptions={QUANTITY_FORMAT}
          hideValueMax
          id="variant-stock-quantity"
          label={t('merchandise.ui.quantityPieces')}
          locale="cs-CZ"
          max={MAX_QUANTITY}
          min={reason === 'ADJUSTMENT' ? -MAX_QUANTITY : MIN_STOCK_QUANTITY}
          name="variantStockQuantity"
          size="sm"
          step={1}
          {...fieldVerdict(quantityRefused && !quantityValid, quantityError)}
        />
        <Button
          appearance="outline"
          isLoading={busy}
          loadingText="Zapisuji…"
          onClick={(event) => submit(event.currentTarget.form)}
          severity="secondary"
          type="button"
        >
          Zapsat pohyb
        </Button>
      </div>
      {error !== null && (
        <StatusText showIcon status="error">
          {error}
        </StatusText>
      )}
      {done !== null && (
        <StatusText showIcon status="success">
          {done}
        </StatusText>
      )}
      {dialog}
    </SectionCard>
  );
};

/** Stock movement for one variant (ledger entry with variantId). */
const VariantStockForm = (props: PanelProps) => {
  const { t } = useModernI18n();
  if (!props.canWrite) {
    return null;
  }
  return (
    <FormRoot
      defaultValues={
        keptDraft<{ values: StockValues }>(`merchandise:variant-stock:${props.product.id}`)?.values ??
        stockValuesOf(props.product.variantRecords?.[0]?.id)
      }
      form={stockForm}
      key={props.product.id}
      translateMessage={t}
    >
      <VariantStockFields {...props} />
    </FormRoot>
  );
};

export const VariantPriceHistory = ({ product }: { readonly product: ProductRecord }) => {
  const { t } = useModernI18n();
  const sorted = priceHistoryRows(product);
  return (
    <SectionCard flush title={t('merchandise.ui.variantPriceHistory')}>
      <ScrollRegion label={t('merchandise.ui.variantPriceHistory')}>
        <Table appearance="line" size="sm">
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeader>Platí od</Table.ColumnHeader>
              <Table.ColumnHeader>Varianta</Table.ColumnHeader>
              <Table.ColumnHeader align="end">Původní cena bez DPH</Table.ColumnHeader>
              <Table.ColumnHeader align="end">Cena bez DPH</Table.ColumnHeader>
              <Table.ColumnHeader align="end">Cena s DPH</Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {sorted.map((row) => (
              <Table.Row key={row.key}>
                <Table.Cell>{row.at.pipe(DateTime.formatIso, formatDateTime)}</Table.Cell>
                <Table.Cell>{row.name}</Table.Cell>
                <Table.Cell align="end" className="tabular-nums">
                  {row.previous === undefined ? 'počáteční cena' : formatMoney(row.previous)}
                </Table.Cell>
                <Table.Cell align="end" className="tabular-nums">
                  {formatMoney(row.net)}
                </Table.Cell>
                <Table.Cell align="end" className="tabular-nums">
                  {row.gross === undefined ? '—' : formatMoney(row.gross)}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </ScrollRegion>
    </SectionCard>
  );
};

const weightInvalid = (text: string) => {
  if (text.trim() === '') {
    return false;
  }
  const weight = Number(text.trim());
  return !Number.isFinite(weight) || weight < 0 || weight > 1_000_000_000;
};

const optionalQuantityInvalid = (text: string) => text.trim() !== '' && parseQuantityText(text) === null;

/** The draft with the tier rows it saves: rows that followed a changed minimum are sent like edited ones. */
const withShownTiers = <Draft extends VariantDetailDraft>(draft: Draft): Draft => {
  if (draft.tiersFromErp === true) {
    return draft;
  }
  const tiers = variantTiersShown(draft);
  return tiers === draft.tiers ? draft : { ...draft, tiers, tiersEdited: true };
};

const invalidCuttingDraft = (draft: CuttingDraft | undefined) =>
  draft?.enabled === true && cuttingOfDraft(draft) === undefined;

/** Whether the detail fields of a variant cannot be saved. */
const variantDetailsInvalid = (draft: VariantDetailDraft) => {
  const saved = withShownTiers(draft);
  return (
    // Imported parameters may carry an empty value; only a value without a name blocks the save.
    draft.parameters.some((parameter) => parameter.label.trim() === '' && parameter.value.trim() !== '') ||
    optionalQuantityInvalid(draft.minimumQuantityText) ||
    optionalQuantityInvalid(draft.packageQuantityText) ||
    (saved.tiersFromErp !== true &&
      saved.tiersEdited &&
      tierRowsInvalid(saved.tiers, parseQuantityText(draft.minimumQuantityText) ?? 1)) ||
    weightInvalid(draft.weightGramsText) ||
    (draft.originalPriceText.trim() !== '' && parseCzkText(draft.originalPriceText) === null) ||
    invalidCuttingDraft(draft.cutting) ||
    draft.description.trim().length > 2000
  );
};

const variantErrorsOf = (drafts: readonly VariantDraft[]) =>
  drafts.map((draft) => ({
    details: variantDetailsInvalid(draft),
    name: draft.name.trim() === '' || draft.name.trim().length > 100,
    price: parseCzk(draft.priceText) === null,
    sku: draft.sku.trim() === '' || draft.sku.trim().length > 64,
  }));

const duplicateSkuOf = (drafts: readonly VariantDraft[]) => {
  const skus = drafts.map((draft) => draft.sku.trim().toLowerCase());
  return skus.some((sku, index) => sku !== '' && skus.indexOf(sku) !== index);
};

const variantsInvalid = (drafts: readonly VariantDraft[]) =>
  duplicateSkuOf(drafts) ||
  variantErrorsOf(drafts).some((entry) => entry.details || entry.name || entry.price || entry.sku);

type EditableVariant = { -readonly [Key in keyof ProductVariant]?: ProductVariant[Key] };

const storedCuttingForDraft = (saved: ProfileCutting | undefined, draft: CuttingDraft | undefined) => {
  const cutting = cuttingOfDraft(draft);
  return saved !== undefined && draft?.enabled === false
    ? { ...(cutting ?? saved), enabled: false }
    : (cutting ?? saved);
};

/**
 * The variant with the detail fields of its draft. A save replaces the whole variant list, so an emptied field drops
 * the key; tiers are sent only when edited (otherwise the server keeps or rescales the stored ones).
 */
const withVariantDetails = (kept: ProductVariant | EditableVariant, draft: VariantDetailDraft): EditableVariant => {
  const {
    cutting: savedCutting,
    description: _description,
    imageSrc: _imageSrc,
    isAction: _isAction,
    isNew: _isNew,
    isRecommended: _isRecommended,
    isSale: _isSale,
    minimumQuantity: _minimumQuantity,
    originalPriceMinor: _originalPriceMinor,
    packageQuantity: _packageQuantity,
    parameters: _parameters,
    sourceUnit: _sourceUnit,
    unit: _unit,
    weightGrams: _weightGrams,
    ...rest
  } = kept;
  const variant: EditableVariant = { ...rest };
  const cutting = storedCuttingForDraft(savedCutting, draft.cutting);
  if (cutting !== undefined) {
    variant.cutting = cutting;
  }
  const parameters: { label: string; unit: string; value: string }[] = [];
  for (const { label, unit, value } of draft.parameters) {
    if (label.trim() !== '') {
      parameters.push({ label: label.trim(), unit: unit.trim(), value: value.trim() });
    }
  }
  if (parameters.length > 0) {
    variant.parameters = parameters;
  }
  if (draft.imageSrc !== '') {
    variant.imageSrc = draft.imageSrc;
  }
  for (const flag of ['isAction', 'isNew', 'isRecommended', 'isSale'] as const) {
    if (draft.flags[flag]) {
      variant[flag] = true;
    }
  }
  const minimum = parseQuantityText(draft.minimumQuantityText);
  if (minimum !== null) {
    variant.minimumQuantity = minimum;
  }
  const orderQuantityMode = variantOrderModeOf(draft, kept.orderQuantityMode);
  if (orderQuantityMode !== undefined) {
    variant.orderQuantityMode = orderQuantityMode;
  }
  const packageQuantity = parseQuantityText(draft.packageQuantityText);
  if (packageQuantity !== null) {
    variant.packageQuantity = packageQuantity;
  }
  if (draft.unit.trim() !== '') {
    variant.unit = draft.unit.trim();
  }
  if (draft.sourceUnit.trim() !== '') {
    variant.sourceUnit = draft.sourceUnit.trim();
  }
  if (draft.description.trim() !== '') {
    variant.description = draft.description.trim();
  }
  const weight = Number(draft.weightGramsText.trim());
  if (draft.weightGramsText.trim() !== '' && weight > 0) {
    variant.weightGrams = weight;
  }
  const original = parseCzkText(draft.originalPriceText);
  if (original !== null && original > 0) {
    variant.originalPriceMinor = original;
  }
  if (draft.tiersEdited && draft.tiersFromErp !== true) {
    variant.priceTiers = priceTiersOf(draft.tiers);
  }
  return variant;
};

/** The variants an UpdateProduct sends for `drafts`; the product's legacy variants stay as they are. */
const variantsOf = (drafts: readonly VariantDraft[], product: ProductRecord): ProductVariant[] => [
  ...drafts.map((draft): ProductVariant => {
    const original = (product.variants ?? []).find((variant) => variant.id !== undefined && variant.id === draft.id);
    const priceMinor = parseCzk(draft.priceText) ?? 0;
    const { priceTiers: _inheritedTiers, ...originalFields } = original ?? {};
    const kept = original?.priceMinor === priceMinor ? original : originalFields;
    // Edited tiers are sent as typed, so the row that repeats the old price follows the new one (the server rescales
    // only tiers it is not sent).
    const oldPrice = original?.priceMinor;
    const saved = withShownTiers(draft);
    const details =
      saved.tiersEdited && oldPrice !== undefined && oldPrice > 0 && oldPrice !== priceMinor
        ? {
            ...saved,
            tiers: saved.tiers.map((tier) =>
              parseCzkText(tier.netText) === oldPrice
                ? {
                    ...tier,
                    grossText: czkText(Math.round(((parseCzkText(tier.grossText) ?? 0) * priceMinor) / oldPrice)),
                    netText: czkText(priceMinor),
                  }
                : tier,
            ),
          }
        : saved;
    const variant = {
      ...withVariantDetails(kept, details),
      active: draft.active,
      attributes: draft.attributes.trim(),
      name: draft.name.trim(),
      priceMinor,
      sku: draft.sku.trim(),
    } satisfies ProductVariant;
    return draft.id === undefined ? variant : { ...variant, id: draft.id };
  }),
  ...(product.variants ?? []).filter((variant) => !isRealVariant(variant)),
];

/**
 * Real variants: each has its own identity, SKU, net price (gross shown), stock and active flag. Editing changes the
 * form only; the Save button sends one UpdateProduct. The server keeps a per-variant price history, so a price
 * change stays traceable. It renders inside the form, so the draft it saves is this product's.
 */
const useVariantsPanel = ({ canWrite, onCommitted, onReload, product, revision }: PanelProps) => {
  const server = variantDraftsOf(product);
  const drafts = Option.getOrElse(useAtomValue(variantDrafts), () => server);
  const setRows = useUpdateVariantRows();
  const sequence = useRef(0);
  const records = new Map((product.variantRecords ?? []).map((record) => [record.id, record] as const));
  const patchDraft = (key: string, next: Partial<VariantDraft>) =>
    setRows((current) =>
      current.map((row) => (row.key === key ? variantRowOf({ ...variantDraftOf(row), ...next }) : row)),
    );
  const save = useProductTabSave<readonly VariantDraft[]>({
    commandOf: (value) => ({ _tag: 'UpdateProduct', id: product.id, patch: { variants: variantsOf(value, product) } }),
    // A product Symmy created: no variant may be added (the ERP owns its variant list).
    isValid: (value) =>
      !variantsInvalid(value) && (!variantsOwnedBySymmy(product) || value.every((draft) => draft.id !== undefined)),
    keepAs: `variants:${product.id}`,
    // Two operators edit different variants of one product: each variant merges on its own.
    merge: mergeKeyedDrafts,
    onReload,
    onSaved: () => onCommitted('Varianty uloženy. Nové ceny uvidí zákazník v e-shopu po obnovení stránky.'),
    reset: (value) => setRows(() => value.map(variantRowOf)),
    revision,
    server,
    value: drafts,
    version: productVersionOf(product),
    // A changed price of a variant from Symmy goes to Pricing first, one variant after another; when Pricing refuses,
    // nothing of the draft is saved.
    writeThrough: (value, confirmed) =>
      Effect.forEach(
        value,
        (draft) => {
          const target = symmyVariantTarget(product, draft.id);
          const before = confirmed.find((entry) => entry.key === draft.key);
          const priceMinor = parseCzk(draft.priceText);
          return target === undefined ||
            priceMinor === null ||
            (before !== undefined && parseCzk(before.priceText) === priceMinor)
            ? Effect.void
            : writeThroughSymmyVariant({
                ...target,
                priceNet: (priceMinor / 100).toFixed(2),
                reason: `Změna ceny varianty ${draft.name.trim()}`,
              }).pipe(Effect.mapError((message) => `Cena varianty ${draft.name.trim()} nebyla uložena: ${message}`));
        },
        { concurrency: 1, discard: true },
      ),
  });

  const addDraft = () => {
    const key = `new-${sequence.current}`;
    setRows((current) => [
      ...current,
      variantRowOf({
        active: true,
        attributes: '',
        key,
        name: '',
        ...EMPTY_VARIANT_DETAILS,
        priceText: moneyInputText(product.currentPriceMinor / 100),
        sku: `${product.sku}-${current.length + 1}`,
      }),
    ]);
    sequence.current += 1;
  };

  return {
    addDraft,
    canWrite,
    drafts,
    // The field messages show once the draft is changed and holds the Save button back.
    errors: variantErrorsOf(drafts),
    patchDraft,
    product,
    records,
    save,
    submitted: save.draft.status === 'invalid',
  };
};

type VariantRecord = NonNullable<ProductRecord['variantRecords']>[number];

const variantFieldVerdict = (submitted: boolean, helpText: string, invalid = false) =>
  fieldVerdict(submitted && invalid, helpText);

/** The gross price a variant row shows: the server's for a saved price, else the preview at today's rate. */
const variantGrossPrice = (
  price: number | null,
  record: VariantRecord | undefined,
  vatRate: number | undefined,
  notSet: string,
) => {
  if (price === null) {
    return '—';
  }
  if (record?.priceMinor === price) {
    return record.grossPriceMinor === undefined ? notSet : formatMoney(record.grossPriceMinor);
  }
  return vatRate === undefined ? notSet : formatMoney(grossUnitPriceMinor(price, vatRate));
};

const variantPlaceholders = (product: ProductRecord) => {
  if (product.sourceGroupId === undefined) {
    return { attributes: 'Hmotnost: 250 g; Forma: zrnková', name: 'např. 250 g / zrnková' };
  }
  return { attributes: 'Vlastnosti varianty (nepovinné)', name: 'např. M6 × 20 / A2' };
};

const variantStockText = (record: VariantRecord | undefined, unit: ProductRecord['unit']) =>
  record === undefined ? (
    <span className="text-fg-secondary">nová</span>
  ) : (
    `${record.stockOnHand} ${record.sourceUnit ?? unit}`
  );

/** The variant's quantity tiers; a changed base price says the tiers follow it when it is saved. */
const renderVariantPriceTiers = (
  record: VariantRecord | undefined,
  unit: ProductRecord['unit'],
  rescaledNote: string | null,
) => {
  if (record?.priceTiers === undefined) {
    return null;
  }
  return (
    <div className="text-fg-secondary text-xs">
      <p>
        Minimum {record.minimumQuantity ?? 1} {record.sourceUnit ?? unit}
        {record.sourceOrderMultiple === undefined ? '' : ` · krok ${record.sourceOrderMultiple}`}
        {record.packageQuantity === undefined ? '' : ` · balení ${record.packageQuantity}`}
      </p>
      {record.priceTiers.map((tier) => (
        <p key={tier.minimumQuantity}>
          Od {tier.minimumQuantity} {record.sourceUnit ?? unit}: {formatMoney(tier.priceMinor)} s DPH ·{' '}
          {formatMoney(tier.priceExcludingVatMinor)} bez DPH
        </p>
      ))}
      {rescaledNote === null ? null : <p className="text-fg-primary">{rescaledNote}</p>}
    </div>
  );
};

/** The gallery, then every photo the product has shown as the server keeps it, then photos unsaved drafts picked. */
const variantImageChoicesOf = (product: ProductRecord, drafts: readonly { readonly imageSrc?: string }[]) => [
  ...new Set([
    ...(product.images ?? []),
    ...(product.photoLibrary ?? []),
    ...[...(product.variantRecords ?? []), ...drafts].flatMap((variant) =>
      variant.imageSrc === undefined || variant.imageSrc === '' ? [] : [variant.imageSrc],
    ),
  ]),
];

const PAGE_SIZE = 20;

/**
 * The page of the list: the page a button or a variant link picked, while the search it was picked for is still
 * typed; a changed search starts at the first page again.
 */
interface Paging {
  readonly page: number;
  readonly search: string;
}

/**
 * The search box and pages of the list, and the variant a link opened: it shows, unfiltered and on its page, and
 * takes the focus once its row is shown.
 */
const useVariantPaging = (drafts: readonly VariantDraft[], selectedKey: string | undefined) => {
  const search = useAtomValue(variantSearch);
  const setSearch = useSetVariantSearch();
  const [paging, setPaging] = useState<Paging>({ page: 0, search: '' });
  const [target, setTarget] = useState<{ readonly clearSearch: boolean; readonly key: string | null }>({
    clearSearch: false,
    key: null,
  });
  const currentTarget = selectedKey ?? null;
  if (currentTarget !== target.key) {
    const index = selectedKey === undefined ? -1 : drafts.findIndex((draft) => draft.key === selectedKey);
    setTarget({ clearSearch: index !== -1, key: currentTarget });
    if (index !== -1) {
      setPaging({ page: Math.floor(index / PAGE_SIZE), search: '' });
    }
  }
  useEffect(() => {
    if (target.clearSearch) {
      setSearch('');
    }
  }, [setSearch, target]);
  const visibleDrafts = drafts.filter((draft) =>
    `${draft.name} ${draft.sku}`.toLocaleLowerCase('cs').includes(search.toLocaleLowerCase('cs')),
  );
  const pageCount = Math.max(1, Math.ceil(visibleDrafts.length / PAGE_SIZE));
  const currentPage = Math.min(paging.search === search ? paging.page : 0, pageCount - 1);
  const pageDrafts = visibleDrafts.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const targetShown = selectedKey !== undefined && pageDrafts.some((draft) => draft.key === selectedKey);
  const focused = useRef<string | null>(null);
  useEffect(() => {
    if (selectedKey === undefined) {
      focused.current = null;
    } else if (targetShown && focused.current !== selectedKey) {
      focused.current = selectedKey;
      document.querySelector<HTMLElement>('[data-variant-target="selected"]')?.focus();
    }
  }, [selectedKey, targetShown]);
  return {
    currentPage,
    pageCount,
    pageDrafts,
    showPage: (page: number) => setPaging({ page, search }),
    visibleCount: visibleDrafts.length,
  };
};

interface VariantRowProps {
  readonly canConfigureCutting: boolean;
  readonly canWrite: boolean;
  readonly classification: ReturnType<typeof classificationChoice>;
  readonly draft: VariantDraft;
  readonly error: ReturnType<typeof variantErrorsOf>[number] | undefined;
  readonly images: readonly string[];
  readonly index: number;
  readonly notSet: string;
  readonly onPatch: (next: Partial<VariantDetailDraft>) => void;
  readonly onToggle: () => void;
  readonly open: boolean;
  readonly placeholders: ReturnType<typeof variantPlaceholders>;
  readonly product: ProductRecord;
  readonly record: VariantRecord | undefined;
  readonly selected: boolean;
  readonly submitted: boolean;
}

const canShowCuttingFor = (canConfigure: boolean, draft: VariantDraft, unit: ProductRecord['unit']) =>
  canConfigure && (draft.cutting !== undefined || (draft.sourceUnit.trim() || draft.unit.trim() || unit) === 'm');

/** One variant: its row of the table and, while open, the row of its detail editor. */
const VariantRow = ({
  canConfigureCutting,
  canWrite,
  classification,
  draft,
  error,
  images,
  index,
  notSet,
  onPatch,
  onToggle,
  open,
  placeholders,
  product,
  record,
  selected,
  submitted,
}: VariantRowProps) => {
  const { t } = useModernI18n();
  const price = parseCzk(draft.priceText);
  const vatRate = classification.current?.ratePercent;
  return (
    <variantsFields.rows.Item index={index}>
      <Table.Row
        aria-current={selected}
        className={selected ? 'bg-primary/10' : ''}
        data-variant-target={selected ? 'selected' : 'none'}
        selected={selected}
        tabIndex={-1}
      >
        <Table.Cell>
          <div className="flex min-w-48 flex-col gap-50">
            <variantsFields.rows.name
              disabled={!canWrite}
              id={`variant-label-${draft.key}`}
              label={<span className="sr-only">Název varianty</span>}
              name={`variant-label-${draft.key}`}
              placeholder={placeholders.name}
              size="sm"
              {...variantFieldVerdict(submitted, 'Zadejte název', error?.name)}
            />
            {selected ? (
              <Badge severity="info" size="sm">
                {t('merchandise.pages.products.detail.variantSelected')}
              </Badge>
            ) : null}
            <variantsFields.rows.attributes
              disabled={!canWrite}
              id={`variant-attrs-${draft.key}`}
              label={<span className="sr-only">Vlastnosti varianty</span>}
              name={`variant-attrs-${draft.key}`}
              placeholder={placeholders.attributes}
              size="sm"
            />
            <VariantDetailsToggle invalid={error?.details === true} onToggle={onToggle} open={open} />
            {renderVariantPriceTiers(
              record,
              product.unit,
              record !== undefined && price !== null && price !== record.priceMinor
                ? t('merchandise.ui.variantTiersRescaled')
                : null,
            )}
          </div>
        </Table.Cell>
        <Table.Cell>
          <div className="w-48">
            <variantsFields.rows.sku
              disabled={!canWrite}
              id={`variant-sku-${draft.key}`}
              label={<span className="sr-only">SKU</span>}
              name={`variant-sku-${draft.key}`}
              size="sm"
              {...variantFieldVerdict(submitted, 'Zadejte SKU', error?.sku)}
            />
          </div>
        </Table.Cell>
        <Table.Cell align="end">
          <div className="ml-auto w-32">
            <variantsFields.rows.price
              // A variant from Symmy saves its price to the ERP (Pricing) first; see writeThrough.
              disabled={!canWrite}
              formatOptions={MONEY_FORMAT}
              id={`variant-price-${draft.key}`}
              label={<span className="sr-only">Cena bez DPH</span>}
              locale="cs-CZ"
              min={0}
              name={`variant-price-${draft.key}`}
              size="sm"
              {...variantFieldVerdict(submitted, 'Zadejte cenu', error?.price)}
            />
          </div>
        </Table.Cell>
        <Table.Cell align="end" className="tabular-nums">
          {variantGrossPrice(price, record, vatRate, notSet)}
        </Table.Cell>
        <Table.Cell align="end" className="tabular-nums">
          {variantStockText(record, product.unit)}
        </Table.Cell>
        <Table.Cell>
          {record === undefined ? (
            <span className="text-fg-secondary">—</span>
          ) : (
            <AvailabilityBadge value={record.availability} />
          )}
        </Table.Cell>
        <Table.Cell>
          {canWrite ? (
            <variantsFields.rows.active disabled={!canWrite} name={`variant-active-${draft.key}`}>
              <span className="sr-only">Aktivní</span>
            </variantsFields.rows.active>
          ) : (
            <Badge severity={draft.active ? 'success' : 'neutral'} size="sm">
              {draft.active ? 'Aktivní' : 'Neaktivní'}
            </Badge>
          )}
        </Table.Cell>
      </Table.Row>
      {open ? (
        <Table.Row>
          <Table.Cell colSpan={7}>
            <VariantDetailEditor
              cuttingInvalid={invalidCuttingDraft(draft.cutting)}
              disabled={!canWrite}
              draft={draft}
              idPrefix={`variant-${draft.key}`}
              images={images}
              mainImage={product.images?.[0]}
              onChange={onPatch}
              productId={product.id}
              showCutting={canShowCuttingFor(canConfigureCutting, draft, product.unit)}
              vatRate={vatRate}
            />
          </Table.Cell>
        </Table.Row>
      ) : null}
    </variantsFields.rows.Item>
  );
};

const VariantsEditor = (props: PanelProps & { readonly vat: CompanyVat }) => {
  const { t } = useModernI18n();
  const { addDraft, canWrite, drafts, errors, patchDraft, product, records, save, submitted } = useVariantsPanel(props);
  const placeholders = variantPlaceholders(product);
  const variantImageChoices = variantImageChoicesOf(product, drafts);
  const taxLabels = useTaxLabels();
  // The product's classification with the rate Tax gives it today; it names the gross preview of an edited price.
  // Staff records always name the classification; only storefront records omit it.
  const classification = classificationChoice(
    props.vat,
    product.taxClassificationCode ?? DEFAULT_TAX_CLASSIFICATION,
    DateTime.nowUnsafe(),
  );
  const [openDetails, setOpenDetails] = useState<string | null>(null);
  const variantDestination = props.variantDestination ?? { kind: 'none' };
  const selectedKey = variantDestination.kind === 'selected' ? variantDestination.draftKey : undefined;
  const { currentPage, pageCount, pageDrafts, showPage, visibleCount } = useVariantPaging(drafts, selectedKey);

  return (
    <>
      {variantDestination.kind === 'unavailable' ? (
        <StatusText showIcon status="warning">
          {t('merchandise.pages.products.detail.variantUnavailable')}
        </StatusText>
      ) : null}
      <p className="text-fg-secondary text-sm">
        {t('merchandise.ui.variantsIntro', { vat: taxLabels.choice(classification) })}
      </p>
      <div className="flex flex-wrap items-center gap-150">
        <variantsFields.search
          id="variant-search"
          label={t('merchandise.ui.searchVariants')}
          name="variant-search"
          placeholder={t('merchandise.ui.variantSearchPlaceholder')}
        />
        <Button
          appearance="outline"
          disabled={currentPage === 0}
          onClick={() => showPage(currentPage - 1)}
          severity="secondary"
        >
          Předchozí
        </Button>
        <span className="text-fg-secondary text-sm">
          Strana {currentPage + 1} z {pageCount} · {visibleCount} variant
        </span>
        <Button
          appearance="outline"
          disabled={currentPage + 1 >= pageCount}
          onClick={() => showPage(currentPage + 1)}
          severity="secondary"
        >
          Další
        </Button>
      </div>
      <SectionCard flush title={`Varianty (${drafts.length})`}>
        {drafts.length === 0 ? (
          <p className="p-200 text-fg-secondary text-sm">
            Produkt zatím nemá prodejní varianty — v e-shopu se prodává jako jeden kus za cenu produktu. Přidejte
            variantu, pokud se prodává například ve více gramážích nebo provedeních.
          </p>
        ) : (
          <ScrollRegion label={t('merchandise.ui.variantsScrollLabel')}>
            <Table appearance="line" size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Název a vlastnosti</Table.ColumnHeader>
                  <Table.ColumnHeader>SKU</Table.ColumnHeader>
                  <Table.ColumnHeader align="end">Cena bez DPH (Kč)</Table.ColumnHeader>
                  <Table.ColumnHeader align="end">S DPH</Table.ColumnHeader>
                  <Table.ColumnHeader align="end">Sklad</Table.ColumnHeader>
                  <Table.ColumnHeader>Dostupnost</Table.ColumnHeader>
                  <Table.ColumnHeader>Aktivní</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {pageDrafts.map((draft) => {
                  const index = drafts.indexOf(draft);
                  return (
                    <VariantRow
                      canConfigureCutting={props.canConfigureCutting === true}
                      canWrite={canWrite}
                      classification={classification}
                      draft={draft}
                      error={errors[index]}
                      images={variantImageChoices}
                      index={index}
                      key={draft.key}
                      notSet={taxLabels.notSet}
                      onPatch={(next) => patchDraft(draft.key, next)}
                      onToggle={() => setOpenDetails((current) => (current === draft.key ? null : draft.key))}
                      open={openDetails === draft.key}
                      placeholders={placeholders}
                      product={product}
                      record={draft.id === undefined ? undefined : records.get(draft.id)}
                      selected={draft.key === selectedKey}
                      submitted={submitted}
                    />
                  );
                })}
              </Table.Body>
            </Table>
          </ScrollRegion>
        )}
      </SectionCard>
      {submitted && duplicateSkuOf(drafts) && (
        <StatusText showIcon status="error">
          SKU variant se nesmí opakovat.
        </StatusText>
      )}
      {variantsOwnedBySymmy(product) && (
        <p className="text-fg-secondary text-sm">Varianty tohoto produktu přidává ERP (Symmy).</p>
      )}
      {canWrite && (
        <div className="flex flex-wrap items-center justify-between gap-150">
          <Button
            appearance="outline"
            disabled={variantsOwnedBySymmy(product)}
            icon="icon-[mdi--plus]"
            onClick={addDraft}
            severity="secondary"
            type="button"
          >
            Přidat variantu
          </Button>
          <ProductTabSaveBar active={props.active ?? true} save={save} />
        </div>
      )}
    </>
  );
};

/** The "Varianty a ceny" tab: the variants form with its Save button, the variant stock movement and price history. */
export const VariantsPanel = (props: PanelProps & { readonly vat: CompanyVat }) => {
  const { canWrite, canMoveStock = canWrite, onCommitted, onReload, product, revision } = props;
  const hasRecords = (product.variantRecords ?? []).length > 0;
  return (
    <div className="flex flex-col gap-250">
      <VariantsForm className="flex flex-col gap-250" drafts={variantDraftsOf(product)}>
        <VariantsEditor {...props} />
      </VariantsForm>
      {hasRecords && (
        <VariantStockForm
          canWrite={canMoveStock}
          onCommitted={onCommitted}
          onReload={onReload}
          product={product}
          revision={revision}
        />
      )}
      {hasRecords && <VariantPriceHistory product={product} />}
    </div>
  );
};
