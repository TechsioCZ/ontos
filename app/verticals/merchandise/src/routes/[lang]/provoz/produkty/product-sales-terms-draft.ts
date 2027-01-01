// Sales-terms drafts: Kč and quantity text parsing and the quantity tier rows the product and variant editors share.
import { Schema } from 'effect';
import type { ProductPatch } from '../../../../../shared/actions/apply-command.ts';
import type { ProductRecord } from '../../../../../shared/apis/records.ts';
import { moneyInputText } from '../../../../form-number.ts';
import {
  firstOrderableQuantity,
  isQuantityMultipleOf,
  normalizeQuantity,
  orderQuantityStep,
} from '@app/merchandise-storefront-contracts/order-quantity';
import type { OrderQuantityMode } from '@app/merchandise-storefront-contracts/merchandise-model';

/** Kč text to minor units; null for empty or invalid text. */
export const parseCzkText = (text: string): number | null => {
  const normalized = text.replaceAll(/\s/gu, '').replace(',', '.');
  if (normalized === '') {
    return null;
  }
  const value = Number(normalized);
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) : null;
};

/** A positive quantity typed as text; null for empty or invalid text. */
export const parseQuantityText = (text: string): number | null => {
  const normalized = text.replaceAll(/\s/gu, '').replace(',', '.');
  if (normalized === '') {
    return null;
  }
  const value = Number(normalized);
  return Number.isFinite(value) && value > 0 ? value : null;
};

export const czkText = (minor: number | undefined): string => (minor === undefined ? '' : moneyInputText(minor / 100));

/** One quantity tier row as typed: from quantity, net and gross price in Kč; `key` names the row. */
export const TierDraftSchema = Schema.Struct({
  grossText: Schema.String,
  key: Schema.Number,
  minimumText: Schema.String,
  netText: Schema.String,
});
export type TierDraft = typeof TierDraftSchema.Type;

export type PriceTiers = NonNullable<ProductRecord['priceTiers']>;

export const tierDraftsOf = (tiers: PriceTiers | undefined): readonly TierDraft[] =>
  (tiers ?? []).map((tier, index) => ({
    grossText: czkText(tier.priceMinor),
    key: index,
    minimumText: String(tier.minimumQuantity),
    netText: czkText(tier.priceExcludingVatMinor),
  }));

/** Whether a tier row cannot be saved: every tier starts above the order minimum and has both prices. */
export const tierRowsInvalid = (tiers: readonly TierDraft[], minimum: number | null): boolean =>
  tiers.some((tier) => {
    const from = parseQuantityText(tier.minimumText);
    return (
      from === null ||
      (minimum !== null && from < minimum) ||
      parseCzkText(tier.netText) === null ||
      parseCzkText(tier.grossText) === null
    );
  });

/**
 * The tier rows as they sell at `minimum` when they were written for the minimum `writtenFor`: a raised minimum moves
 * the rows below it up to it, and the rows it then starts on merge into the one that started highest (its price is what
 * the new minimum buys); a lowered minimum takes the rows that started at the old one down with it. The same list when
 * nothing moves, so the operator's own rows below the minimum still show their error.
 */
export const tiersAtMinimum = (
  tiers: readonly TierDraft[],
  writtenFor: number | null,
  minimum: number | null,
): readonly TierDraft[] => {
  if (writtenFor === null || minimum === null || writtenFor === minimum) {
    return tiers;
  }
  const at = (tier: TierDraft) => ({ ...tier, minimumText: String(minimum) });
  if (minimum < writtenFor) {
    return tiers.some((tier) => parseQuantityText(tier.minimumText) === writtenFor)
      ? tiers.map((tier) => (parseQuantityText(tier.minimumText) === writtenFor ? at(tier) : tier))
      : tiers;
  }
  const reached = tiers.flatMap((tier) => {
    const from = parseQuantityText(tier.minimumText);
    return from !== null && from <= minimum ? [{ from, tier }] : [];
  });
  const [first] = reached;
  if (first === undefined || reached.every((row) => row.from === minimum)) {
    return tiers;
  }
  let top = first;
  for (const row of reached) {
    top = row.from >= top.from ? row : top;
  }
  return tiers.flatMap((tier) => {
    if (tier === first.tier) {
      return [at(top.tier)];
    }
    return reached.some((row) => row.tier === tier) ? [] : [tier];
  });
};

/** A variant's order minimum as typed: empty is 1; null for invalid text. */
export const variantMinimumOf = (text: string): number | null => (text.trim() === '' ? 1 : parseQuantityText(text));

/** A variant's tier rows as they sell at its typed minimum ({@link tiersAtMinimum}); moved rows are saved. */
export const variantTiersShown = (draft: {
  readonly minimumQuantityText: string;
  readonly tiers: readonly TierDraft[];
  readonly tiersMinimumText: string;
}): readonly TierDraft[] =>
  tiersAtMinimum(draft.tiers, variantMinimumOf(draft.tiersMinimumText), variantMinimumOf(draft.minimumQuantityText));

/** What the operator is told when the rows follow a changed minimum ({@link tiersAtMinimum}); null when none moved. */
export const tiersAtMinimumNote = (
  written: readonly TierDraft[],
  shown: readonly TierDraft[],
  minimum: number | null,
): string | null =>
  shown === written || minimum === null
    ? null
    : `Množstevní ceny se posunuly na minimální odběr ${minimum}${
        shown.length < written.length ? '; ze sloučených platí cena od nejvyššího množství' : ''
      }. Uloží se tak, jak jsou zobrazené.`;

/** The tiers a valid draft saves, ascending by quantity. */
export const priceTiersOf = (tiers: readonly TierDraft[]): PriceTiers =>
  tiers
    .map((tier) => ({
      minimumQuantity: parseQuantityText(tier.minimumText) ?? 0,
      priceExcludingVatMinor: parseCzkText(tier.netText) ?? 0,
      priceMinor: parseCzkText(tier.grossText) ?? 0,
    }))
    .toSorted((left, right) => left.minimumQuantity - right.minimumQuantity);

/** Whether two saved tier lists are the same. */
export const sameTiers = (left: PriceTiers, right: PriceTiers): boolean =>
  left.length === right.length &&
  left.every((tier, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      other.minimumQuantity === tier.minimumQuantity &&
      other.priceExcludingVatMinor === tier.priceExcludingVatMinor &&
      other.priceMinor === tier.priceMinor
    );
  });

/** The key a newly added tier row gets. */
export const nextTierKey = (tiers: readonly TierDraft[]): number => {
  let next = 0;
  for (const tier of tiers) {
    next = Math.max(next, tier.key + 1);
  }
  return next;
};

/** Why a minimum whose order rule the ERP owns (`sourceOrderMultiple`) is shown but cannot be edited here. */
export const erpOrderMultipleHelp =
  'Minimální odběr a odběrový krok určuje ABRA. Každý údaj lze změnit samostatně v ABŘE.';

/** Why a pack the ERP owns (`sourcePackaging`) is shown but cannot be edited here. */
export const erpPackageHelp = 'Velikost balení určuje ERP (Abra). Změňte ji v ERP.';

/** Why a weight or length the ERP owns (`sourceWeight`, `sourceLength`) is shown but cannot be edited here. */
export const erpMeasurementHelp = 'Hodnotu určuje ERP (Abra). Změňte ji v ERP.';

/** Why tiers the ERP owns (`sourcePriceTiers`) are shown but cannot be edited here. */
export const erpTiersHelp = 'Množstevní ceny určuje ERP (Abra). Změňte je v ERP.';

/** The order mode a stored value means: only `MINIMUM_MULTIPLE` is a multiple; anything else is the legacy mode. */
export const orderModeOf = (mode: string | undefined): OrderQuantityMode =>
  mode === 'MINIMUM_MULTIPLE' ? 'MINIMUM_MULTIPLE' : 'LEGACY_PACKAGES';

/** A product without variants whose order rule the ERP owns: its mode is shown, never edited (the ERP's multiple or pack). */
export const orderModeLockedOf = (product: Pick<ProductRecord, 'sourceOrderMultiple' | 'sourcePackaging'>): boolean =>
  product.sourceOrderMultiple !== undefined || product.sourcePackaging === true;

/** The order rule fields of a variant draft: the ERP's fixed rule locks the mode, as it does for a product. */
export interface VariantOrderRuleDraft {
  readonly orderQuantityMode?: OrderQuantityMode | undefined;
  readonly packageFromErp?: boolean | undefined;
  readonly sourceOrderMultiple?: number | undefined;
}

/** Whether a variant's mode is shown, never edited: the ERP's multiple or pack fixes it. */
export const variantOrderModeLockedOf = (draft: VariantOrderRuleDraft): boolean =>
  draft.sourceOrderMultiple !== undefined || draft.packageFromErp === true;

/**
 * The mode a variant saves: the staff choice, or the mode the row stores when the ERP fixes it (the server recomputes an
 * ERP-fixed row, so a choice there would not be kept).
 */
export const variantOrderModeOf = (
  draft: VariantOrderRuleDraft,
  stored: OrderQuantityMode | undefined,
): OrderQuantityMode | undefined => (variantOrderModeLockedOf(draft) ? stored : orderModeOf(draft.orderQuantityMode));

const shownText = (value: number): string => normalizeQuantity(value).toString().replace('.', ',');

export const erpStepLabel = (step: number, unit: string) => `Násobky kroku ${shownText(step)} ${unit.trim()}`.trim();

/**
 * The order rule as the shopper meets it, e.g. "Zákazník může objednat 10, 20, 30 … ks"; null without a minimum. Only the
 * storefront's own rule ({@link orderQuantityStep}, {@link firstOrderableQuantity}) decides the numbers shown.
 */
export const orderRulePreview = (rule: {
  readonly minimum: number | null;
  readonly mode: OrderQuantityMode;
  readonly packageQuantity: number | null;
  readonly sourceOrderMultiple?: number | undefined;
  readonly unit: string;
}): string | null => {
  if (rule.minimum === null) {
    return null;
  }
  const quantity = {
    minimumQuantity: rule.minimum,
    orderQuantityMode: rule.mode,
    packageQuantity: rule.packageQuantity ?? undefined,
    sourceOrderMultiple: rule.sourceOrderMultiple,
  };
  const unit = rule.unit.trim() === '' ? '' : ` ${rule.unit.trim()}`;
  const step = orderQuantityStep(quantity);
  if (step === undefined) {
    return `Zákazník může objednat od ${shownText(rule.minimum)}${unit} v libovolném množství.`;
  }
  const first = firstOrderableQuantity(quantity);
  const shown = [0, 1, 2].map((index) => shownText(first + index * step));
  const preview = `Zákazník může objednat ${shown.join(', ')} …${unit}`;
  if (
    rule.sourceOrderMultiple !== undefined &&
    rule.packageQuantity !== null &&
    !isQuantityMultipleOf(rule.packageQuantity, step)
  ) {
    return `${preview}. Ke kontrole: balení ${shownText(rule.packageQuantity)}${unit} není násobkem kroku ${shownText(step)}${unit}.`;
  }
  return preview;
};

/** The sales terms of one product as its draft holds them. */
export interface SalesTermsDraft {
  readonly minimumText: string;
  readonly orderMode: OrderQuantityMode;
  readonly originalText: string;
  readonly packageText: string;
  readonly sourceUnit: string;
  readonly tiers: readonly TierDraft[];
  /** The minimum `tiers` were written for: the rows follow a minimum changed since ({@link tiersAtMinimum}). */
  readonly tiersMinimumText: string;
}

/** The product fields the sales terms read. */
export type SalesTermsProduct = Pick<ProductRecord, 'sourcePriceTiers' | 'sourceUnit' | 'unit' | 'variantRecords'>;

export const hasRealVariants = (product: SalesTermsProduct): boolean => (product.variantRecords ?? []).length > 0;

/** The tier rows the draft saves: its rows as they sell at its minimum. */
export const shownTiersOf = (draft: SalesTermsDraft): readonly TierDraft[] =>
  tiersAtMinimum(draft.tiers, parseQuantityText(draft.tiersMinimumText), parseQuantityText(draft.minimumText));

/** Only the changed sales terms. A patch cannot delete a key: an emptied unit sends the product's unit, no price 0. */
export const salesTermsPatchOf = (
  draft: SalesTermsDraft,
  confirmed: SalesTermsDraft,
  product: SalesTermsProduct,
): ProductPatch => {
  const patch: { -readonly [Key in keyof ProductPatch]: ProductPatch[Key] } = {};
  const sourceUnit = draft.sourceUnit.trim();
  if (sourceUnit !== confirmed.sourceUnit.trim()) {
    if (sourceUnit !== '') {
      patch.sourceUnit = sourceUnit;
    } else if (product.sourceUnit !== undefined) {
      patch.sourceUnit = product.unit;
    }
  }
  if (draft.originalText.trim() !== confirmed.originalText.trim()) {
    patch.originalPriceMinor = parseCzkText(draft.originalText) ?? 0;
  }
  if (hasRealVariants(product)) {
    return patch;
  }
  const minimum = parseQuantityText(draft.minimumText) ?? 1;
  if (minimum !== parseQuantityText(confirmed.minimumText)) {
    patch.minimumQuantity = minimum;
  }
  // An emptied package sends 0 (no package): the owner treats only a positive package as a step.
  const packageQuantity = draft.packageText.trim() === '' ? 0 : parseQuantityText(draft.packageText);
  if (packageQuantity !== null && packageQuantity !== (parseQuantityText(confirmed.packageText) ?? 0)) {
    patch.packageQuantity = packageQuantity;
  }
  if (draft.orderMode !== confirmed.orderMode) {
    patch.orderQuantityMode = draft.orderMode;
  }
  const tiers = priceTiersOf(shownTiersOf(draft));
  if (product.sourcePriceTiers !== true && !sameTiers(tiers, priceTiersOf(shownTiersOf(confirmed)))) {
    patch.priceTiers = tiers;
  }
  return patch;
};

/** Why a unit the ERP owns (`sourceUnitOwned`) is shown but cannot be edited here. */
export const erpUnitHelp = 'Jednotku určuje ERP (Abra). Změňte ji v ERP.';
