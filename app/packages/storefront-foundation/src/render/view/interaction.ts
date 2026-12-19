import { Schema } from 'effect';

import type { RenderPurchaseFacts, RenderVariant } from './page-view.ts';

/**
 * The state of the Variant selection of a Product page in the browser. A choice is made in place: the page is not
 * reloaded, scrolled or refocused, and what the owners answered is shown only for the choice it was asked for. Every
 * ask has a number; an answer that carries the number of an ask that was superseded is dropped, so a late price of a
 * Variant the visitor already left never overwrites the one they chose (#1647, B2-36).
 */
export interface SelectionState {
  /** The ask in flight: an answer is the answer to this exact Variant, quantity and unit, and to no other. */
  readonly asked?: PurchaseAsk | undefined;
  /** What the last answer said, and only for `answered`. */
  readonly facts?: RenderPurchaseFacts | undefined;
  readonly phase: 'ANSWERED' | 'FAILED' | 'IDLE' | 'PENDING';
  readonly quantity: string;
  /** The number of the ask in flight or answered last. */
  readonly request: number;
  /** The audience and Market the page was made for; an answer read for another scope is dropped. */
  readonly scope: string;
  readonly selectedVariantId?: string | undefined;
}

/** The quantity a page is rendered for, and the one a selection starts from. */
export const INITIAL_QUANTITY = '1';

export interface PurchaseAsk {
  readonly quantity: string;
  readonly request: number;
  readonly unitId: string;
  readonly variantId: string;
}

export const initialSelection = (
  quantity: string,
  scope: string,
  preselectedVariantId?: string,
  facts?: RenderPurchaseFacts,
): SelectionState => ({
  facts,
  phase: facts === undefined ? 'IDLE' : 'ANSWERED',
  quantity,
  request: 0,
  scope,
  selectedVariantId: preselectedVariantId,
});

export interface Transition {
  /** The ask to make of the server, none when the choice cannot be asked about. */
  readonly ask?: PurchaseAsk | undefined;
  readonly state: SelectionState;
}

const askFor = (state: SelectionState, variants: readonly RenderVariant[]): Transition => {
  const variant = variants.find(({ id }) => id === state.selectedVariantId);
  const request = state.request + 1;
  // No Variant, or one that has no unit: neither a price nor an availability can be asked, and any answer in flight
  // belongs to a choice that is gone.
  const { asked: _asked, facts: _left, ...kept } = state;
  if (variant?.unitId === undefined) {
    return { state: { ...kept, phase: 'IDLE', request } };
  }
  const ask: PurchaseAsk = { quantity: state.quantity, request, unitId: variant.unitId, variantId: variant.id };
  return { ask, state: { ...kept, asked: ask, phase: 'PENDING', request } };
};

/** The visitor chose a Variant. */
export const selectVariant = (
  state: SelectionState,
  variants: readonly RenderVariant[],
  variantId: string,
): Transition =>
  state.selectedVariantId === variantId && state.phase !== 'FAILED'
    ? { state }
    : askFor({ ...state, selectedVariantId: variantId }, variants);

/**
 * The visitor left the choice of a Variant open again, as when an option of it is unchosen: nothing is asked, nothing of
 * the Variant left is kept, and an answer for it that is still on the way is dropped.
 */
export const openChoice = (state: SelectionState, variants: readonly RenderVariant[]): Transition => {
  const { selectedVariantId, ...open } = state;
  return selectedVariantId === undefined ? { state } : askFor(open, variants);
};

/** The visitor changed the quantity; it is kept as the text it was typed as. */
export const changeQuantity = (
  state: SelectionState,
  variants: readonly RenderVariant[],
  quantity: string,
): Transition => (state.quantity === quantity ? { state } : askFor({ ...state, quantity }, variants));

const withoutFacts = ({ asked: _asked, facts: _left, ...kept }: SelectionState): SelectionState => kept;

/** An answer of the server for an ask, or its failure. An answer for any ask but the latest is dropped. */
export const receive = (state: SelectionState, request: number, answer?: RenderPurchaseFacts): SelectionState => {
  const { asked } = state;
  if (request !== state.request || state.phase !== 'PENDING' || asked === undefined) {
    return state;
  }
  // An answer is bound to the purchase it was asked for, in the scope the page was made for, and is no answer to any other.
  if (
    answer === undefined ||
    answer.variantId !== asked.variantId ||
    answer.quantity !== asked.quantity ||
    answer.unitId !== asked.unitId ||
    answer.scope !== state.scope
  ) {
    return { ...withoutFacts(state), phase: 'FAILED' };
  }
  const { asked: _answered, ...settled } = state;
  return { ...settled, facts: answer, phase: 'ANSWERED' };
};

/** What the purchase part of the page says, each state its own: nothing stands in for another. */
export const PurchaseStatusSchema = Schema.Literals([
  'ANSWERED',
  'CANNOT_BE_ASKED',
  'EMPTY',
  'NO_CHOICE',
  'PENDING',
  'UNAVAILABLE',
]);
export type PurchaseStatus = typeof PurchaseStatusSchema.Type;

export const purchaseStatus = (state: SelectionState, variants: readonly RenderVariant[]): PurchaseStatus => {
  if (variants.length === 0) {
    return 'EMPTY';
  }
  const variant = variants.find(({ id }) => id === state.selectedVariantId);
  if (variant === undefined) {
    return 'NO_CHOICE';
  }
  if (variant.unitId === undefined) {
    return 'CANNOT_BE_ASKED';
  }
  if (state.phase === 'PENDING') {
    return 'PENDING';
  }
  return state.phase === 'ANSWERED' ? 'ANSWERED' : 'UNAVAILABLE';
};
